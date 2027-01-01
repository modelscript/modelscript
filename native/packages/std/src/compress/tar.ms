// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX.1-1988 USTAR tar archive writer and reader (`@modelscript/std/compress/tar`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const TAR_BLOCK: isize = 512;
const TAR_TYPE_FILE: u8 = 48u8;        // '0'
const TAR_TYPE_DIR: u8 = 53u8;         // '5'
const TAR_TYPE_GNU_LONGNAME: u8 = 76u8; // 'L'
const TAR_TYPE_PAX_GLOBAL: u8 = 103u8;  // 'g'
const TAR_TYPE_PAX_EXT: u8 = 120u8;     // 'x'
const TAR_MAX_OCTAL_SIZE: u64 = 0o77777777777 as u64; // 8 GiB - 1 (11 octal digits)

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

function hasNonAscii(s: String): bool {
  for (let i: isize = 0; i < s.len; i += 1) {
    if (byteAt(s.data, i) >= 128u8) return true;
  }
  return false;
}

function findUstarSplit(name: String): isize {
  if (name.len <= 100) return 0;
  let limit: isize = name.len - 101;
  if (limit < 0) limit = 0;
  let scan: isize = 155;
  if (scan > name.len - 1) scan = name.len - 1;
  while (scan >= limit) {
    if (byteAt(name.data, scan) == 47u8) {
      if (name.len - scan - 1 <= 100 && scan <= 155) {
        return scan;
      }
    }
    scan -= 1;
  }
  return -1;
}

function decimalDigitsLen(v: isize): isize {
  if (v <= 0) return 1;
  let n = v;
  let d: isize = 0;
  while (n > 0) {
    n = n / 10;
    d += 1;
  }
  return d;
}

function writeDecimalU64(buf: ByteBuffer, val: u64): void {
  if (val == (0 as u64)) {
    buf.writeByte(48);
    return;
  }
  let tmp = new ByteBuffer(24);
  let v = val;
  while (v > (0 as u64)) {
    tmp.writeByte((48 as u64 + (v % (10 as u64))) as i32);
    v = v / (10 as u64);
  }
  let i = tmp.len - 1;
  while (i >= 0) {
    buf.writeByte(byteAt(tmp.data, i) as i32);
    i -= 1;
  }
}

// Emits a POSIX.1-2001 PAX extended header record: `<len> <key>=<val>\n`.
function writePaxRecord(buf: ByteBuffer, key: String, val: String): void {
  // baseLen = ' ' + key + '=' + val + '\n'
  let baseLen = 1 + key.len + 1 + val.len + 1;
  let total = baseLen + decimalDigitsLen(baseLen);
  let recalc = baseLen + decimalDigitsLen(total);
  while (recalc != total) {
    total = recalc;
    recalc = baseLen + decimalDigitsLen(total);
  }
  writeDecimalU64(buf, total as u64);
  buf.writeByte(32); // ' '
  buf.writeView(key);
  buf.writeByte(61); // '='
  buf.writeView(val);
  buf.writeByte(10); // '\n'
}

function parsePaxSize(val: String): u64 throws Error {
  if (val.isEmpty()) throw tarErr(ErrorKind.InvalidInput, "tar: empty PAX size" as u8*);
  let acc: u64 = 0 as u64;
  for (let i: isize = 0; i < val.len; i += 1) {
    let b = byteAt(val.data, i);
    if (b < 48u8 || b > 57u8) throw tarErr(ErrorKind.InvalidInput, "tar: invalid PAX size" as u8*);
    acc = acc * (10 as u64) + ((b - 48u8) as u64);
  }
  return acc;
}

function writeUstarHeaderAndPayload(
  buf: ByteBuffer,
  name: String,
  mode: u32,
  uid: u32,
  gid: u32,
  dataSize: u64,
  mtime: u64,
  typeFlag: u8,
  data: u8*,
  useUstarSplit: bool
): void {
  let hdr: u8* = 0 as u8*;
  unsafe {
    hdr = alloc(TAR_BLOCK as usize) as u8*;
  }
  zeroBytes(hdr as usize, TAR_BLOCK as usize);

  if (name.len <= 100) {
    if (name.len > 0 && (name.data as usize) != 0) {
      copyBytes(hdr as usize, name.data as usize, name.len as usize);
    }
  } else if (useUstarSplit) {
    let splitPos = findUstarSplit(name);
    if (splitPos > 0) {
      copyBytes(hdr as usize + 345, name.data as usize, splitPos as usize);
      let tailLen = name.len - splitPos - 1;
      copyBytes(hdr as usize, name.data as usize + splitPos as usize + 1, tailLen as usize);
    } else {
      copyBytes(hdr as usize, name.data as usize, 100);
    }
  } else {
    copyBytes(hdr as usize, name.data as usize, 100);
  }

  writeOctal(hdr, 100, 8, mode as u64);
  writeOctal(hdr, 108, 8, uid as u64);
  writeOctal(hdr, 116, 8, gid as u64);
  let headerSize = dataSize if dataSize <= TAR_MAX_OCTAL_SIZE else (0 as u64);
  writeOctal(hdr, 124, 12, headerSize);
  writeOctal(hdr, 136, 12, mtime);
  unsafe {
    hdr[156] = typeFlag;
    hdr[257] = 117u8; hdr[258] = 115u8; hdr[259] = 116u8;
    hdr[260] = 97u8; hdr[261] = 114u8; hdr[262] = 0u8;
    hdr[263] = 48u8; hdr[264] = 48u8;
  }

  let chksum = computeHeaderChecksum(hdr);
  writeOctal(hdr, 148, 7, chksum as u64);
  setByteAt(hdr, 155, 32u8);

  buf.writeBytes(hdr, TAR_BLOCK);

  let payloadLen: isize = dataSize as isize;
  if (payloadLen > 0 && (data as usize) != 0) {
    buf.writeBytes(data, payloadLen);
    let rem = payloadLen % TAR_BLOCK;
    if (rem != 0) {
      let padLen = TAR_BLOCK - rem;
      let pad: u8* = 0 as u8*;
      unsafe {
        pad = alloc(padLen as usize) as u8*;
      }
      zeroBytes(pad as usize, padLen as usize);
      buf.writeBytes(pad, padLen);
    }
  }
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
    let dataSize: u64 = 0 as u64;
    if (entry.typeFlag != TAR_TYPE_DIR && entry.size > 0 && (entry.data as usize) != 0) {
      dataSize = entry.size as u64;
    }

    let name = entry.name;
    let needPaxPath = findUstarSplit(name) < 0 || hasNonAscii(name);
    let needPaxSize = dataSize > TAR_MAX_OCTAL_SIZE;
    if (needPaxPath || needPaxSize) {
      let pax = new ByteBuffer(name.len + 64);
      if (needPaxPath) {
        writePaxRecord(pax, String.fromCString("path" as usize), name);
      }
      if (needPaxSize) {
        let sizeBuf = new ByteBuffer(24);
        writeDecimalU64(sizeBuf, dataSize);
        writePaxRecord(pax, String.fromCString("size" as usize), sizeBuf.toView());
      }
      writeUstarHeaderAndPayload(
        this.buf,
        String.fromCString("PaxHeaders/entry" as usize),
        0o644 as u32,
        entry.uid,
        entry.gid,
        pax.len as u64,
        entry.mtime,
        TAR_TYPE_PAX_EXT,
        pax.data,
        false
      );
    }

    writeUstarHeaderAndPayload(
      this.buf,
      name,
      entry.mode,
      entry.uid,
      entry.gid,
      dataSize,
      entry.mtime,
      entry.typeFlag,
      entry.data,
      !needPaxPath
    );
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

// Reads POSIX.1-1988 USTAR and POSIX.1-2001 PAX (`x`/`g`) + GNU LongName (`L`) tar archives.
export class TarReader {
  private data: u8*;
  private len: isize;
  private pos: isize;
  private done: bool;
  private globalPaxPath: String;
  private extPath: String;
  private hasExtSize: bool;
  private extSize: u64;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len if len > 0 else 0;
    this.pos = 0;
    this.done = (data as usize) == 0 || len <= 0;
    this.globalPaxPath = String.new(0, 0);
    this.extPath = String.new(0, 0);
    this.hasExtSize = false;
    this.extSize = 0 as u64;
  }

  private parsePaxPayload(payload: u8*, payloadLen: isize, isGlobal: bool): void throws Error {
    let keyPath = String.fromCString("path" as usize);
    let keySize = String.fromCString("size" as usize);
    let off: isize = 0;
    while (off < payloadLen) {
      let sp = off;
      let recLen: isize = 0;
      let sawDigit = false;
      while (sp < payloadLen) {
        let b = byteAt(payload, sp);
        if (b == 32u8) break;
        if (b < 48u8 || b > 57u8) {
          throw tarErr(ErrorKind.InvalidInput, "tar: invalid PAX record length" as u8*);
        }
        recLen = recLen * 10 + ((b - 48u8) as isize);
        sawDigit = true;
        sp += 1;
      }
      if (!sawDigit || sp >= payloadLen || recLen <= (sp - off + 2) || off + recLen > payloadLen) {
        throw tarErr(ErrorKind.InvalidInput, "tar: malformed PAX record" as u8*);
      }
      let recEnd = off + recLen;
      let kvStart = sp + 1;
      let kvEnd = recEnd - 1; // strip trailing '\n'
      if (byteAt(payload, kvEnd) != 10u8) {
        throw tarErr(ErrorKind.InvalidInput, "tar: PAX record missing newline" as u8*);
      }
      let eq = kvStart;
      while (eq < kvEnd && byteAt(payload, eq) != 61u8) eq += 1;
      if (eq < kvEnd) {
        let key = String.fromBytes(ptrAdd(payload, kvStart), eq - kvStart);
        let val = String.fromBytes(ptrAdd(payload, eq + 1), kvEnd - eq - 1);
        if (key.equals(keyPath)) {
          if (isGlobal) {
            this.globalPaxPath = val;
          } else {
            this.extPath = val;
          }
        } else if (key.equals(keySize) && !isGlobal) {
          this.extSize = parsePaxSize(val);
          this.hasExtSize = true;
        }
      }
      off = recEnd;
    }
  }

  next(): TarEntry? throws Error {
    this.extPath = String.new(0, 0);
    this.hasExtSize = false;
    this.extSize = 0 as u64;

    while (true) {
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

      if (typeFlag != TAR_TYPE_PAX_EXT && typeFlag != TAR_TYPE_PAX_GLOBAL && typeFlag != TAR_TYPE_GNU_LONGNAME) {
        if (this.hasExtSize) {
          sizeU64 = this.extSize;
        }
        if (this.extPath.len > 0) {
          fullName = this.extPath;
        } else if (this.globalPaxPath.len > 0) {
          fullName = this.globalPaxPath;
        }
      }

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

      if (typeFlag == TAR_TYPE_PAX_EXT || typeFlag == TAR_TYPE_PAX_GLOBAL) {
        this.parsePaxPayload(entryData, size, typeFlag == TAR_TYPE_PAX_GLOBAL);
        continue;
      }
      if (typeFlag == TAR_TYPE_GNU_LONGNAME) {
        let n = size;
        while (n > 0 && byteAt(entryData, n - 1) == 0u8) n -= 1;
        this.extPath = String.fromBytes(entryData, n);
        continue;
      }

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
}
