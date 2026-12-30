// SPDX-License-Identifier: AGPL-3.0-or-later
// Files and directories with RAII `destructor()` and `throws Error` semantics (`@modelscript/std/fs/file`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import {
  Descriptor,
  INVALID_DESCRIPTOR,
  OpenFlags,
  closeDescriptor,
  openPath,
  readDescriptor,
  writeDescriptor,
} from "@modelscript/std/sys/pal";
import {
  FileKind,
  SeekWhence,
  makeDirectory,
  openDirectory,
  pathKind,
  pathSize,
  pathStat,
  readDirectoryRaw,
  readLinkPath,
  removeDirectory,
  renamePath,
  seekDescriptor,
  symlinkPath,
  truncateDescriptor,
  unlinkPath,
} from "@modelscript/std/sys/pal/fs";
import { InputStream, OutputStream, Seek, copyStream, readToEnd, writeAll } from "@modelscript/std/io/stream";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { Path } from "@modelscript/std/fs/path";
import { getEnvironment } from "@modelscript/std/sys/env";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

let gTempCounter: u64 = 0 as u64;

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function readLittleEndianU32(base: usize): u32 {
  unsafe {
    let p = base as u8*;
    return (p[0] as u32)
      | ((p[1] as u32) << (8 as u32))
      | ((p[2] as u32) << (16 as u32))
      | ((p[3] as u32) << (24 as u32));
  }
}

function readLittleEndianI64(base: usize): i64 {
  let lo = readLittleEndianU32(base) as u64;
  let hi = readLittleEndianU32(base + 4) as u64;
  return (lo | (hi << (32 as u64))) as i64;
}

export struct DirectoryEntry {
  name: String;
  isDirectory: bool;
}

export struct TempFile {
  path: String;
  file: File;
}

export struct FileMetadata {
  kind: i32;
  size: i64;
  isFile: bool;
  isDirectory: bool;
  isSymlink: bool;
  accessedNs: i64;
  modifiedNs: i64;
  createdNs: i64;
}

@resource
export class File implements InputStream, OutputStream, Seek {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  @closes("default")
  dispose(): void {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  private static openWithFlags(path: String, flags: i32): File throws Error {
    let fd = openPath(path.data as usize, path.len as usize, flags);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new File(fd as Descriptor);
  }

  static open(path: String): File throws Error {
    return File.openWithFlags(path, OpenFlags.Read);
  }

  static create(path: String): File throws Error {
    return File.openWithFlags(path, OpenFlags.Write | OpenFlags.Create | OpenFlags.Truncate);
  }

  // Atomically creates a new file, failing with `ErrorKind.AlreadyExists` if it already exists (`O_CREAT | O_EXCL`).
  static createExclusive(path: String): File throws Error {
    return File.openWithFlags(path, OpenFlags.Write | OpenFlags.Create | OpenFlags.Exclusive);
  }

  // Atomically creates a uniquely named temporary file inside `$TMPDIR` (or `/tmp`),
  // retrying on `ErrorKind.AlreadyExists`.
  static createTemp(prefix: String): TempFile throws Error {
    let lastErr = Error.new(ErrorKind.AlreadyExists, 20);
    for (let attempt: i32 = 0; attempt < 16; attempt += 1) {
      let candidate = File.tempPath(prefix);
      let opened: File? = null;
      let retry = false;
      try {
        opened = File.createExclusive(candidate);
      } catch (e) {
        if (e.kind == ErrorKind.AlreadyExists) {
          lastErr = e;
          retry = true;
        } else {
          throw e;
        }
      }
      if (!retry && opened != null) {
        return TempFile { path: candidate, file: opened };
      }
    }
    throw lastErr;
  }

  static openAppend(path: String): File throws Error {
    return File.openWithFlags(path, OpenFlags.Write | OpenFlags.Create | OpenFlags.Append);
  }

  static exists(path: String): bool {
    return pathKind(path.data as usize, path.len as usize) >= 0;
  }

  static isFile(path: String): bool {
    return pathKind(path.data as usize, path.len as usize) == FileKind.Regular;
  }

  static size(path: String): i64 throws Error {
    let size = pathSize(path.data as usize, path.len as usize);
    if (size < (0 as i64)) throw Error.fromErrno(-size as i32);
    return size;
  }

  static remove(path: String): void throws Error {
    let n = unlinkPath(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  @alloc(ManualScratch)
  private static statWithFollow(path: String, followSymlinks: bool): FileMetadata throws Error {
    let mark = scratchMark();
    let buf = scratchAlloc(40);
    let rc = pathStat(path.data as usize, path.len as usize, followSymlinks, buf);
    let kind: i32 = 0;
    let size: i64 = 0 as i64;
    let accessedNs: i64 = 0 as i64;
    let modifiedNs: i64 = 0 as i64;
    let createdNs: i64 = 0 as i64;
    unsafe {
      let slots = buf as i64*;
      kind = slots[0] as i32;
      size = slots[1];
      accessedNs = slots[2];
      modifiedNs = slots[3];
      createdNs = slots[4];
    }
    scratchReset(mark);
    if (rc < 0) throw Error.fromNegativeErrno(rc);
    return FileMetadata {
      kind: kind,
      size: size,
      isFile: kind == (FileKind.Regular as i32),
      isDirectory: kind == (FileKind.Directory as i32),
      isSymlink: kind == (FileKind.Symlink as i32),
      accessedNs: accessedNs,
      modifiedNs: modifiedNs,
      createdNs: createdNs,
    };
  }

  @alloc(ManualScratch)
  static stat(path: String): FileMetadata throws Error {
    return File.statWithFollow(path, true);
  }

  @alloc(ManualScratch)
  static lstat(path: String): FileMetadata throws Error {
    return File.statWithFollow(path, false);
  }

  static rename(src: String, dst: String): void throws Error {
    let n = renamePath(src.data as usize, src.len as usize, dst.data as usize, dst.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static symlink(target: String, link: String): void throws Error {
    let n = symlinkPath(target.data as usize, target.len as usize, link.data as usize, link.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  @alloc(ManualScratch)
  static readLink(path: String): String throws Error {
    let cap: usize = 4096;
    while (true) {
      let mark = scratchMark();
      let buf = scratchAlloc(cap);
      let n = readLinkPath(path.data as usize, path.len as usize, buf, cap);
      if (n < 0) {
        scratchReset(mark);
        throw Error.fromNegativeErrno(n);
      }
      if ((n as usize) >= cap && cap < (65536 as usize)) {
        scratchReset(mark);
        cap = cap * (2 as usize);
        continue;
      }
      let len = n as usize;
      let copy = alloc(len + 1);
      if (len > 0) copyBytes(copy, buf, len);
      unsafe {
        (copy as u8*)[len] = 0u8;
      }
      scratchReset(mark);
      return String.new(copy, len as isize);
    }
    return "";
  }

  static readAll(path: String): String throws Error {
    let file = File.open(path);
    try {
      return readToEnd(file);
    } finally {
      file.close() catch (_e) {};
    }
  }

  static writeAll(path: String, data: String): void throws Error {
    let file = File.create(path);
    writeAll(file, data);
    file.close();
  }

  static copy(src: String, dst: String): void throws Error {
    let input = File.open(src);
    let output = File.create(dst);
    copyStream(input, output);
    output.flush();
    output.close();
    input.close();
  }

  // Returns a unique path candidate inside `$TMPDIR` (or `/tmp`) using monotonic time, a counter, and OS entropy.
  static tempPath(prefix: String): String {
    let envDir = getEnvironment("TMPDIR");
    let base: String = "/tmp";
    if (envDir != null) {
      let d = envDir;
      if (d.len > 0) base = d;
    }
    gTempCounter = gTempCounter + (1 as u64);
    let ts = monotonicNowNs();
    let rnd: u64 = 0 as u64;
    let rndBuf = alloc(8);
    if (fillRandomBytes(rndBuf, 8) == 0) {
      unsafe {
        rnd = (rndBuf as u64*)[0];
      }
    }
    let name = new ByteBuffer(prefix.len + 72);
    if (prefix.len > 0) {
      name.writeView(prefix);
      name.writeByte('-' as i32);
    }
    name.writeDecimalU64(ts);
    name.writeByte('-' as i32);
    name.writeDecimalU64(gTempCounter);
    name.writeByte('-' as i32);
    name.writeDecimalU64(rnd);
    return Path.join(base, name.toView());
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let n = readDescriptor(this.descriptor as i32, buffer as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  write(data: u8*, len: usize): i32 throws Error {
    let n = writeDescriptor(this.descriptor as i32, data as usize, len);
    if (n < 0) throw Error.fromNegativeErrno(n);
    return n;
  }

  flush(): void throws Error {}

  truncate(size: i64): void throws Error {
    let n = truncateDescriptor(this.descriptor as i32, size);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  seek(offset: i64, whence: i32): i64 throws Error {
    let position = seekDescriptor(this.descriptor as i32, offset, whence);
    if (position < (0 as i64)) throw Error.fromErrno(-position as i32);
    return position;
  }

  position(): i64 throws Error {
    return this.seek(0 as i64, SeekWhence.Current);
  }

  rewind(): i64 throws Error {
    return this.seek(0 as i64, SeekWhence.Start);
  }

  @closes
  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export class Directory {
  static exists(path: String): bool {
    return pathKind(path.data as usize, path.len as usize) == FileKind.Directory;
  }

  static create(path: String): void throws Error {
    let n = makeDirectory(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static createAll(path: String): void throws Error {
    if (path.len <= 0 || Directory.exists(path)) return;
    for (let i: isize = 1; i < path.len; i += 1) {
      if (strByteAt(path, i) == '/') {
        let prefix = path.slice(0, i);
        if (!Directory.exists(prefix)) Directory.create(prefix);
      }
    }
    if (!Directory.exists(path)) Directory.create(path);
  }

  static remove(path: String): void throws Error {
    let n = removeDirectory(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static removeAll(path: String): void throws Error {
    if (!File.exists(path)) return;
    if (!Directory.exists(path)) {
      File.remove(path);
      return;
    }
    let entries = Directory.read(path);
    for (let i: isize = 0; i < entries.len; i += 1) {
      let entry = entries.get(i);
      let child = Path.join(path, entry.name);
      if (entry.isDirectory) Directory.removeAll(child);
      else File.remove(child);
    }
    Directory.remove(path);
  }

  private static walkInto(dir: String, out: Vector<String>): void throws Error {
    let entries = Directory.read(dir);
    for (let i: isize = 0; i < entries.len; i += 1) {
      let entry = entries.get(i);
      let child = Path.join(dir, entry.name);
      if (entry.isDirectory) {
        Directory.walkInto(child, out);
      } else {
        out.push(child);
      }
    }
  }

  // Recursively lists all non-directory file paths under `root`.
  static walk(root: String): Vector<String> throws Error {
    let out = new Vector<String>(16);
    Directory.walkInto(root, out);
    return out;
  }

  static read(path: String): Vector<DirectoryEntry> throws Error {
    let fd = openDirectory(path.data as usize, path.len as usize);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    try {
      let result = new Vector<DirectoryEntry>(16);
      let bufCap: usize = 8192;
      let buf = alloc(bufCap);
      let cookie: i64 = 0 as i64;
      while (true) {
        let used = readDirectoryRaw(fd, buf, bufCap, cookie);
        if (used < 0) {
          throw Error.fromNegativeErrno(used);
        }
        if (used == 0) break;
        let pos: usize = 0;
        let end = used as usize;
        let progressed = false;
        while (pos + 24 <= end) {
          let nextCookie = readLittleEndianI64(buf + pos);
          let nameLen = readLittleEndianU32(buf + pos + 16) as usize;
          let kind: i32 = 0;
          unsafe {
            kind = ((buf + pos + 20) as u8*)[0] as i32;
          }
          if (nameLen > bufCap - 24) {
            throw Error.new(ErrorKind.Other, 0);
          }
          if (pos + 24 + nameLen > end) break;
          let isDot = false;
          let isDotDot = false;
          unsafe {
            let namePtr = (buf + pos + 24) as u8*;
            isDot = nameLen == 1 && namePtr[0] == '.';
            isDotDot = nameLen == 2 && namePtr[0] == '.' && namePtr[1] == '.';
          }
          if (!isDot && !isDotDot) {
            let nameBuf = alloc(nameLen + 1);
            copyBytes(nameBuf, buf + pos + 24, nameLen);
            unsafe {
              (nameBuf as u8*)[nameLen] = 0u8;
            }
            result.push(DirectoryEntry {
              name: String.new(nameBuf, nameLen as isize),
              isDirectory: kind == FileKind.Directory
            });
          }
          cookie = nextCookie;
          pos = pos + (24 as usize) + nameLen;
          progressed = true;
        }
        if (!progressed) {
          throw Error.new(ErrorKind.Other, 0);
        }
      }
      return result;
    } finally {
      closeDescriptor(fd);
    }
  }
}
