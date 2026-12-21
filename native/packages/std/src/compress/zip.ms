// SPDX-License-Identifier: AGPL-3.0-or-later
// PKZIP archive writer and reader supporting method 0 (Store) and method 8 (Deflate)
// (`@modelscript/std/compress/zip`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { crc32 } from "./crc32";
import { DEFAULT_MAX_INFLATE_BYTES, deflateRaw, inflateRawWithLimit } from "./deflate";

const ZIP_SIG_LOCAL: u32 = 0x04034B50 as u32;
const ZIP_SIG_CENTRAL: u32 = 0x02014B50 as u32;
const ZIP_SIG_EOCD: u32 = 0x06054B50 as u32;
const ZIP_VERSION_NEEDED: u32 = 20 as u32;
const ZIP_VERSION_MADE_BY: u32 = 20 as u32;
const ZIP_METHOD_STORE: i32 = 0;
const ZIP_METHOD_DEFLATE: i32 = 8;

function zipErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function ptrAdd(data: u8*, off: isize): u8* {
  unsafe {
    return ((data as usize) + (off as usize)) as u8*;
  }
}

function readU16LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32) | ((data[pos + 1] as u32) << (8 as u32));
  }
}

function readU32LE(data: u8*, pos: isize): u32 {
  unsafe {
    return (data[pos] as u32)
      | ((data[pos + 1] as u32) << (8 as u32))
      | ((data[pos + 2] as u32) << (16 as u32))
      | ((data[pos + 3] as u32) << (24 as u32));
  }
}

function writeU16LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
}

function writeU32LE(buf: ByteBuffer, v: u32): void {
  buf.writeByte((v & (255 as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (255 as u32)) as i32);
  buf.writeByte(((v >> (24 as u32)) & (255 as u32)) as i32);
}

export struct ZipEntry {
  name: String;
  method: i32;
  crc32: u32;
  compressedSize: isize;
  uncompressedSize: isize;
  localHeaderOffset: isize;
  dataOffset: isize;
}

// Writes PKZIP archives supporting Stored (0) and Deflated (8) entries into an arena-backed ByteBuffer.
export class ZipWriter {
  private buf: ByteBuffer;
  private records: Vector<ZipEntry>;
  private finished: bool;

  constructor() {
    this.buf = new ByteBuffer(1024);
    this.records = new Vector<ZipEntry>(8);
    this.finished = false;
  }

  private writeEntryInternal(name: String, method: i32, checksum: u32, payload: u8*, compLen: isize, rawLen: isize): void {
    if (this.finished) return;
    let localOff = this.buf.len;

    // Local file header (30 bytes + name)
    writeU32LE(this.buf, ZIP_SIG_LOCAL);
    writeU16LE(this.buf, ZIP_VERSION_NEEDED);
    writeU16LE(this.buf, 0 as u32); // general purpose bit flag
    writeU16LE(this.buf, method as u32);
    writeU16LE(this.buf, 0 as u32); // mod time
    writeU16LE(this.buf, 0 as u32); // mod date
    writeU32LE(this.buf, checksum);
    writeU32LE(this.buf, compLen as u32);
    writeU32LE(this.buf, rawLen as u32);
    writeU16LE(this.buf, name.len as u32);
    writeU16LE(this.buf, 0 as u32); // extra field length
    if (name.len > 0 && (name.data as usize) != 0) {
      this.buf.writeBytes(name.data, name.len);
    }

    let dataOff = this.buf.len;
    if (compLen > 0 && (payload as usize) != 0) {
      this.buf.writeBytes(payload, compLen);
    }

    this.records.push(ZipEntry {
      name: String.fromBytes(name.data, name.len),
      method: method,
      crc32: checksum,
      compressedSize: compLen,
      uncompressedSize: rawLen,
      localHeaderOffset: localOff,
      dataOffset: dataOff,
    });
  }

  addStored(name: String, data: u8*, len: isize): void {
    let actualLen: isize = len if (len > 0 && (data as usize) != 0) else 0;
    let checksum = crc32(data, actualLen);
    this.writeEntryInternal(name, ZIP_METHOD_STORE, checksum, data, actualLen, actualLen);
  }

  addDeflated(name: String, data: u8*, len: isize): void {
    let actualLen: isize = len if (len > 0 && (data as usize) != 0) else 0;
    let checksum = crc32(data, actualLen);
    let deflated = deflateRaw(data, actualLen);
    this.writeEntryInternal(name, ZIP_METHOD_DEFLATE, checksum, deflated.data, deflated.len, actualLen);
  }

  // Stores deflated when smaller than raw bytes, otherwise uses Store (method 0).
  addFile(name: String, data: u8*, len: isize): void {
    let actualLen: isize = len if (len > 0 && (data as usize) != 0) else 0;
    let checksum = crc32(data, actualLen);
    if (actualLen == 0) {
      this.writeEntryInternal(name, ZIP_METHOD_STORE, checksum, 0 as u8*, 0, 0);
      return;
    }
    let deflated = deflateRaw(data, actualLen);
    if (deflated.len < actualLen) {
      this.writeEntryInternal(name, ZIP_METHOD_DEFLATE, checksum, deflated.data, deflated.len, actualLen);
    } else {
      this.writeEntryInternal(name, ZIP_METHOD_STORE, checksum, data, actualLen, actualLen);
    }
  }

  finish(): ByteBuffer {
    if (this.finished) return this.buf;
    let cdStart = this.buf.len;
    let count = this.records.len;

    for (let i: isize = 0; i < count; i += 1) {
      let e = this.records.get(i);
      writeU32LE(this.buf, ZIP_SIG_CENTRAL);
      writeU16LE(this.buf, ZIP_VERSION_MADE_BY);
      writeU16LE(this.buf, ZIP_VERSION_NEEDED);
      writeU16LE(this.buf, 0 as u32); // flags
      writeU16LE(this.buf, e.method as u32);
      writeU16LE(this.buf, 0 as u32); // mod time
      writeU16LE(this.buf, 0 as u32); // mod date
      writeU32LE(this.buf, e.crc32);
      writeU32LE(this.buf, e.compressedSize as u32);
      writeU32LE(this.buf, e.uncompressedSize as u32);
      writeU16LE(this.buf, e.name.len as u32);
      writeU16LE(this.buf, 0 as u32); // extra len
      writeU16LE(this.buf, 0 as u32); // comment len
      writeU16LE(this.buf, 0 as u32); // disk number start
      writeU16LE(this.buf, 0 as u32); // internal file attributes
      writeU32LE(this.buf, 0 as u32); // external file attributes
      writeU32LE(this.buf, e.localHeaderOffset as u32);
      if (e.name.len > 0 && (e.name.data as usize) != 0) {
        this.buf.writeBytes(e.name.data, e.name.len);
      }
    }

    let cdSize = this.buf.len - cdStart;

    // End of central directory record (22 bytes)
    writeU32LE(this.buf, ZIP_SIG_EOCD);
    writeU16LE(this.buf, 0 as u32); // disk number
    writeU16LE(this.buf, 0 as u32); // central directory start disk
    writeU16LE(this.buf, count as u32);
    writeU16LE(this.buf, count as u32);
    writeU32LE(this.buf, cdSize as u32);
    writeU32LE(this.buf, cdStart as u32);
    writeU16LE(this.buf, 0 as u32); // comment length

    this.finished = true;
    return this.buf;
  }
}

// Reads PKZIP archives supporting Stored (0) and Deflated (8) entries with CRC-32 and size verification.
export class ZipReader {
  private data: u8*;
  private len: isize;
  private entryList: Vector<ZipEntry>;
  private parsed: bool;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len if len > 0 else 0;
    this.entryList = new Vector<ZipEntry>(8);
    this.parsed = false;
  }

  static open(data: u8*, len: isize): ZipReader throws Error {
    let reader = new ZipReader(data, len);
    reader.ensureParsed();
    return reader;
  }

  private ensureParsed(): void throws Error {
    if (this.parsed) return;
    if ((this.data as usize) == 0 || this.len < 22) {
      throw zipErr(ErrorKind.UnexpectedEof, "zip: archive too short" as u8*);
    }

    // Locate EOCD scanning backward from end (max comment size is 65535 bytes)
    let minPos: isize = 0;
    if (this.len > 65557) minPos = this.len - 65557;
    let eocdPos: isize = -1;
    let scan: isize = this.len - 22;
    while (scan >= minPos) {
      if (readU32LE(this.data, scan) == ZIP_SIG_EOCD) {
        let commentLen = readU16LE(this.data, scan + 20) as isize;
        if (scan + 22 + commentLen == this.len) {
          eocdPos = scan;
          break;
        }
      }
      scan -= 1;
    }

    if (eocdPos < 0) {
      throw zipErr(ErrorKind.InvalidInput, "zip: end of central directory not found" as u8*);
    }

    let totalEntries = readU16LE(this.data, eocdPos + 10) as isize;
    let cdSize = readU32LE(this.data, eocdPos + 12) as isize;
    let cdOffset = readU32LE(this.data, eocdPos + 16) as isize;

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdPos) {
      throw zipErr(ErrorKind.InvalidInput, "zip: invalid central directory bounds" as u8*);
    }

    let pos = cdOffset;
    let cdEnd = cdOffset + cdSize;
    for (let i: isize = 0; i < totalEntries; i += 1) {
      if (pos + 46 > cdEnd) {
        throw zipErr(ErrorKind.UnexpectedEof, "zip: truncated central directory header" as u8*);
      }
      if (readU32LE(this.data, pos) != ZIP_SIG_CENTRAL) {
        throw zipErr(ErrorKind.InvalidInput, "zip: invalid central directory signature" as u8*);
      }

      let method = readU16LE(this.data, pos + 10) as i32;
      let crc = readU32LE(this.data, pos + 16);
      let compSize = readU32LE(this.data, pos + 20) as isize;
      let uncompSize = readU32LE(this.data, pos + 24) as isize;
      let nameLen = readU16LE(this.data, pos + 28) as isize;
      let extraLen = readU16LE(this.data, pos + 30) as isize;
      let commentLen = readU16LE(this.data, pos + 32) as isize;
      let localOff = readU32LE(this.data, pos + 42) as isize;

      if (pos + 46 + nameLen + extraLen + commentLen > cdEnd) {
        throw zipErr(ErrorKind.UnexpectedEof, "zip: truncated central directory entry fields" as u8*);
      }

      let name = String.fromBytes(ptrAdd(this.data, pos + 46), nameLen);

      if (localOff < 0 || localOff + 30 > this.len) {
        throw zipErr(ErrorKind.UnexpectedEof, "zip: truncated local file header" as u8*);
      }
      if (readU32LE(this.data, localOff) != ZIP_SIG_LOCAL) {
        throw zipErr(ErrorKind.InvalidInput, "zip: invalid local file header signature" as u8*);
      }
      let localNameLen = readU16LE(this.data, localOff + 26) as isize;
      let localExtraLen = readU16LE(this.data, localOff + 28) as isize;
      let dataOff = localOff + 30 + localNameLen + localExtraLen;
      if (dataOff < 0 || compSize < 0 || dataOff + compSize > this.len) {
        throw zipErr(ErrorKind.UnexpectedEof, "zip: entry payload out of bounds" as u8*);
      }

      this.entryList.push(ZipEntry {
        name: name,
        method: method,
        crc32: crc,
        compressedSize: compSize,
        uncompressedSize: uncompSize,
        localHeaderOffset: localOff,
        dataOffset: dataOff,
      });

      pos += 46 + nameLen + extraLen + commentLen;
    }

    this.parsed = true;
  }

  entries(): Vector<ZipEntry> throws Error {
    this.ensureParsed();
    return this.entryList;
  }

  count(): isize throws Error {
    this.ensureParsed();
    return this.entryList.len;
  }

  extractEntryWithLimit(entry: ZipEntry, maxOutputBytes: isize): ByteBuffer throws Error {
    this.ensureParsed();
    if (entry.dataOffset < 0 || entry.compressedSize < 0 || entry.dataOffset + entry.compressedSize > this.len) {
      throw zipErr(ErrorKind.UnexpectedEof, "zip: entry data out of bounds" as u8*);
    }

    let payload = ptrAdd(this.data, entry.dataOffset);
    let out = new ByteBuffer(0);

    if (entry.method == ZIP_METHOD_STORE) {
      if (entry.compressedSize != entry.uncompressedSize) {
        throw zipErr(ErrorKind.InvalidInput, "zip: stored entry size mismatch" as u8*);
      }
      if (entry.uncompressedSize > maxOutputBytes) {
        throw zipErr(ErrorKind.OutOfBounds, "zip: entry exceeds output limit" as u8*);
      }
      out = new ByteBuffer(entry.uncompressedSize);
      if (entry.uncompressedSize > 0) {
        copyBytes(out.data as usize, payload as usize, entry.uncompressedSize as usize);
        out.len = entry.uncompressedSize;
      }
    } else if (entry.method == ZIP_METHOD_DEFLATE) {
      out = inflateRawWithLimit(payload, entry.compressedSize, maxOutputBytes);
    } else {
      throw zipErr(ErrorKind.InvalidInput, "zip: unsupported compression method" as u8*);
    }

    if (out.len != entry.uncompressedSize) {
      throw zipErr(ErrorKind.InvalidInput, "zip: uncompressed size mismatch" as u8*);
    }
    let actualCrc = crc32(out.data, out.len);
    if (actualCrc != entry.crc32) {
      throw zipErr(ErrorKind.InvalidInput, "zip: CRC-32 mismatch" as u8*);
    }

    return out;
  }

  extractEntry(entry: ZipEntry): ByteBuffer throws Error {
    return this.extractEntryWithLimit(entry, DEFAULT_MAX_INFLATE_BYTES);
  }

  extractWithLimit(name: String, maxOutputBytes: isize): ByteBuffer throws Error {
    this.ensureParsed();
    for (let i: isize = 0; i < this.entryList.len; i += 1) {
      let e = this.entryList.get(i);
      if (e.name.equals(name)) {
        return this.extractEntryWithLimit(e, maxOutputBytes);
      }
    }
    throw zipErr(ErrorKind.NotFound, "zip: entry not found" as u8*);
  }

  extract(name: String): ByteBuffer throws Error {
    return this.extractWithLimit(name, DEFAULT_MAX_INFLATE_BYTES);
  }
}
