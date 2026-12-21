// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX.1-1988 USTAR tar archive writer and reader (`@modelscript/std/compress/tar`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const TAR_BLOCK: isize = 512;
const TAR_TYPE_FILE: u8 = 48u8; // '0'
const TAR_TYPE_DIR: u8 = 53u8;  // '5'

function tarErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function byteAt(data: u8*, pos: isize): u8 {
  unsafe {
    return data[pos];
  }
}

function setByteAt(data: u8*, pos: isize, val: u8): void {
  unsafe {
    data[pos] = val;
  }
}

function ptrAdd(data: u8*, off: isize): u8* {
  unsafe {
    return ((data as usize) + (off as usize)) as u8*;
  }
}

function writeOctal(hdr: u8*, offset: isize, fieldLen: isize, val: u64): void {
  let digits = fieldLen - 1;
  setByteAt(hdr, offset + digits, 0u8);
  let v = val;
  let i = digits - 1;
  while (i >= 0) {
    setByteAt(hdr, offset + i, (48u64 + (v & (7u64))) as u8);
    v = v >> (3 as u64);
    i -= 1;
  }
}

function parseOctal(hdr: u8*, offset: isize, fieldLen: isize): u64 throws Error {
  let i: isize = 0;
  while (i < fieldLen && (byteAt(hdr, offset + i) == 32u8 || byteAt(hdr, offset + i) == 0u8)) {
    i += 1;
  }
  let val: u64 = 0 as u64;
  while (i < fieldLen) {
    let b = byteAt(hdr, offset + i);
    if (b == 0u8 || b == 32u8) break;
    if (b < 48u8 || b > 55u8) {
      throw tarErr(ErrorKind.InvalidInput, "tar: invalid octal field" as u8*);
    }
    val = (val << (3 as u64)) | ((b - 48u8) as u64);
    i += 1;
  }
  return val;
}

function readCStringField(hdr: u8*, offset: isize, maxLen: isize): String {
  let n: isize = 0;
  while (n < maxLen && byteAt(hdr, offset + n) != 0u8) n += 1;
  return String.fromBytes(ptrAdd(hdr, offset), n);
}

function isZeroBlock(block: u8*): bool {
  for (let i: isize = 0; i < TAR_BLOCK; i += 1) {
    if (byteAt(block, i) != 0u8) return false;
  }
  return true;
}

function computeHeaderChecksum(hdr: u8*): u32 {
  let sum: u32 = 0 as u32;
  for (let i: isize = 0; i < TAR_BLOCK; i += 1) {
    if (i >= 148 && i < 156) {
      sum = sum + (32 as u32); // ASCII ' '
    } else {
      sum = sum + (byteAt(hdr, i) as u32);
    }
  }
  return sum;
}

function hasUstarMagic(hdr: u8*): bool {
  return byteAt(hdr, 257) == 117u8 && byteAt(hdr, 258) == 115u8 && byteAt(hdr, 259) == 116u8 &&
    byteAt(hdr, 260) == 97u8 && byteAt(hdr, 261) == 114u8 && (byteAt(hdr, 262) == 0u8 || byteAt(hdr, 262) == 32u8);
}

export struct TarEntry {
  name: String;
  mode: u32;
  uid: u32;
  gid: u32;
  size: isize;
  mtime: u64;
  typeFlag: u8;
  data: u8*;

  isDirectory(): bool {
    return this.typeFlag == TAR_TYPE_DIR;
  }

  isFile(): bool {
    return this.typeFlag == TAR_TYPE_FILE || this.typeFlag == 0u8;
  }

  toView(): String {
    return String.new(this.data as usize, this.size);
  }
}

// Writes POSIX.1-1988 USTAR tar archives into an arena-backed ByteBuffer.
export class TarWriter {
  private buf: ByteBuffer;
  private finished: bool;

  constructor() {
    this.buf = new ByteBuffer(1024);
    this.finished = false;
  }

  addEntry(entry: TarEntry): void {
    let hdr: u8* = 0 as u8*;
    unsafe {
      hdr = alloc(TAR_BLOCK as usize) as u8*;
    }
    zeroBytes(hdr as usize, TAR_BLOCK as usize);

    // Split long paths across USTAR `prefix` (155) and `name` (100) if possible.
    let name = entry.name;
    if (name.len <= 100) {
      if (name.len > 0 && (name.data as usize) != 0) {
        copyBytes(hdr as usize, name.data as usize, name.len as usize);
      }
    } else {
      let splitPos: isize = -1;
      let limit: isize = name.len - 101;
      if (limit < 0) limit = 0;
      let scan: isize = 155;
      if (scan > name.len - 1) scan = name.len - 1;
      while (scan >= limit) {
        if (byteAt(name.data, scan) == 47u8) {
          if (name.len - scan - 1 <= 100 && scan <= 155) {
            splitPos = scan;
            break;
          }
        }
        scan -= 1;
      }
      if (splitPos > 0) {
        copyBytes((hdr as usize + 345), name.data as usize, splitPos as usize);
        let tailLen = name.len - splitPos - 1;
        copyBytes(hdr as usize, (name.data as usize + splitPos as usize + 1), tailLen as usize);
      } else {
        let copyLen: isize = 100;
        copyBytes(hdr as usize, name.data as usize, copyLen as usize);
      }
    }

    let dataSize: isize = 0;
    if (entry.typeFlag != TAR_TYPE_DIR && entry.size > 0 && (entry.data as usize) != 0) {
      dataSize = entry.size;
    }

    writeOctal(hdr, 100, 8, entry.mode as u64);
    writeOctal(hdr, 108, 8, entry.uid as u64);
    writeOctal(hdr, 116, 8, entry.gid as u64);
    writeOctal(hdr, 124, 12, dataSize as u64);
    writeOctal(hdr, 136, 12, entry.mtime);
    unsafe {
      hdr[156] = entry.typeFlag;

      // USTAR magic ("ustar\0") and version ("00")
      hdr[257] = 117u8; hdr[258] = 115u8; hdr[259] = 116u8;
      hdr[260] = 97u8; hdr[261] = 114u8; hdr[262] = 0u8;
      hdr[263] = 48u8; hdr[264] = 48u8;
    }

    // Checksum: 6 octal digits, NUL, space
    let chksum = computeHeaderChecksum(hdr);
    writeOctal(hdr, 148, 7, chksum as u64);
    setByteAt(hdr, 155, 32u8);

    this.buf.writeBytes(hdr, TAR_BLOCK);

    if (dataSize > 0) {
      this.buf.writeBytes(entry.data, dataSize);
      let rem = dataSize % TAR_BLOCK;
      if (rem != 0) {
        let padLen = TAR_BLOCK - rem;
        let pad: u8* = 0 as u8*;
        unsafe {
          pad = alloc(padLen as usize) as u8*;
        }
        zeroBytes(pad as usize, padLen as usize);
        this.buf.writeBytes(pad, padLen);
      }
    }
  }

  addFile(name: String, data: u8*, len: isize): void {
    let entry = TarEntry {
      name: name,
      mode: 0o644 as u32,
      uid: 0 as u32,
      gid: 0 as u32,
      size: len if len > 0 else 0,
      mtime: 0 as u64,
      typeFlag: TAR_TYPE_FILE,
      data: data,
    };
    this.addEntry(entry);
  }

  addFileWithMeta(name: String, data: u8*, len: isize, mode: u32, mtime: u64): void {
    let entry = TarEntry {
      name: name,
      mode: mode,
      uid: 0 as u32,
      gid: 0 as u32,
      size: len if len > 0 else 0,
      mtime: mtime,
      typeFlag: TAR_TYPE_FILE,
      data: data,
    };
    this.addEntry(entry);
  }

  addDirectory(name: String): void {
    let entry = TarEntry {
      name: name,
      mode: 0o755 as u32,
      uid: 0 as u32,
      gid: 0 as u32,
      size: 0,
      mtime: 0 as u64,
      typeFlag: TAR_TYPE_DIR,
      data: 0 as u8*,
    };
    this.addEntry(entry);
  }

  finish(): ByteBuffer {
    if (!this.finished) {
      let trailer: u8* = 0 as u8*;
      unsafe {
        trailer = alloc((TAR_BLOCK * 2) as usize) as u8*;
      }
      zeroBytes(trailer as usize, (TAR_BLOCK * 2) as usize);
      this.buf.writeBytes(trailer, TAR_BLOCK * 2);
      this.finished = true;
    }
    return this.buf;
  }
}

// Reads POSIX.1-1988 USTAR tar archives sequentially without copying file payloads.
export class TarReader {
  private data: u8*;
  private len: isize;
  private pos: isize;
  private done: bool;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len if len > 0 else 0;
    this.pos = 0;
    this.done = (data as usize) == 0 || len <= 0;
  }

  next(): TarEntry? throws Error {
    if (this.done) return null;
    if (this.pos + TAR_BLOCK > this.len) {
      if (this.pos == this.len) {
        this.done = true;
        return null;
      }
      throw tarErr(ErrorKind.UnexpectedEof, "tar: truncated header block" as u8*);
    }

    let hdr = ptrAdd(this.data, this.pos);
    if (isZeroBlock(hdr)) {
      this.done = true;
      return null;
    }

    let expectedSum = parseOctal(hdr, 148, 8) as u32;
    let actualSum = computeHeaderChecksum(hdr);
    if (actualSum != expectedSum) {
      throw tarErr(ErrorKind.InvalidInput, "tar: header checksum mismatch" as u8*);
    }

    let rawName = readCStringField(hdr, 0, 100);
    let fullName = rawName;
    if (hasUstarMagic(hdr)) {
      let prefix = readCStringField(hdr, 345, 155);
      if (prefix.len > 0) {
        let joined = new ByteBuffer(prefix.len + 1 + rawName.len);
        joined.writeView(prefix);
        joined.writeByte(47); // '/'
        joined.writeView(rawName);
        fullName = joined.toView();
      }
    }

    let mode = parseOctal(hdr, 100, 8) as u32;
    let uid = parseOctal(hdr, 108, 8) as u32;
    let gid = parseOctal(hdr, 116, 8) as u32;
    let sizeU64 = parseOctal(hdr, 124, 12);
    let mtime = parseOctal(hdr, 136, 12);
    let typeFlag = byteAt(hdr, 156);

    let dataStart = this.pos + TAR_BLOCK;
    if (sizeU64 > ((this.len - dataStart) as u64)) {
      throw tarErr(ErrorKind.UnexpectedEof, "tar: entry payload exceeds archive size" as u8*);
    }
    let size = sizeU64 as isize;
    let entryData = ptrAdd(this.data, dataStart) if size > 0 else (0 as u8*);

    let padded = size;
    let rem = size % TAR_BLOCK;
    if (rem != 0) padded = size + (TAR_BLOCK - rem);
    this.pos = dataStart + padded;

    return TarEntry {
      name: fullName,
      mode: mode,
      uid: uid,
      gid: gid,
      size: size,
      mtime: mtime,
      typeFlag: typeFlag,
      data: entryData,
    };
  }
}
