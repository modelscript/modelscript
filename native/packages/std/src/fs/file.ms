// SPDX-License-Identifier: AGPL-3.0-or-later
// Files and directories with RAII `destructor()` and `throws Error` semantics (`@modelscript/std/fs/file`).
import { Error, ERROR_KIND_OTHER } from "@modelscript/std/core/error";
import {
  Descriptor,
  INVALID_DESCRIPTOR,
  OPEN_APPEND,
  OPEN_CREATE,
  OPEN_READ,
  OPEN_TRUNCATE,
  OPEN_WRITE,
  closeDescriptor,
  openPath,
  readDescriptor,
  writeDescriptor,
} from "@modelscript/std/sys/pal";
import {
  FILE_KIND_DIRECTORY,
  FILE_KIND_REGULAR,
  SEEK_CURRENT,
  SEEK_START,
  makeDirectory,
  openDirectory,
  pathKind,
  pathSize,
  readDirectoryRaw,
  removeDirectory,
  seekDescriptor,
  unlinkPath,
} from "@modelscript/std/sys/pal/wasi-fs";
import { InputStream, OutputStream, readToEnd, writeAll } from "@modelscript/std/io/stream";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Vector } from "@modelscript/std/coll/vector";
import { Path } from "@modelscript/std/fs/path";
import { StringView } from "@modelscript/std/text/string-view";

function readLittleEndianU32(base: usize): u32 {
  let p = base as u8*;
  return (p[0] as u32)
    | ((p[1] as u32) << (8 as u32))
    | ((p[2] as u32) << (16 as u32))
    | ((p[3] as u32) << (24 as u32));
}

function readLittleEndianI64(base: usize): i64 {
  let lo = readLittleEndianU32(base) as u64;
  let hi = readLittleEndianU32(base + 4) as u64;
  return (lo | (hi << (32 as u64))) as i64;
}

export struct DirectoryEntry {
  name: StringView;
  isDirectory: bool;
}

export class File implements InputStream, OutputStream {
  private descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.descriptor = descriptor;
  }

  destructor() {
    if ((this.descriptor as i32) >= 0) {
      closeDescriptor(this.descriptor as i32);
      this.descriptor = INVALID_DESCRIPTOR;
    }
  }

  private static openWithFlags(path: StringView, flags: i32): File throws Error {
    let fd = openPath(path.data as usize, path.len as usize, flags);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    return new File(fd as Descriptor);
  }

  static open(path: StringView): File throws Error {
    return try File.openWithFlags(path, OPEN_READ);
  }

  static create(path: StringView): File throws Error {
    return try File.openWithFlags(path, OPEN_WRITE | OPEN_CREATE | OPEN_TRUNCATE);
  }

  static openAppend(path: StringView): File throws Error {
    return try File.openWithFlags(path, OPEN_WRITE | OPEN_CREATE | OPEN_APPEND);
  }

  static exists(path: StringView): bool {
    return pathKind(path.data as usize, path.len as usize) >= 0;
  }

  static isFile(path: StringView): bool {
    return pathKind(path.data as usize, path.len as usize) == FILE_KIND_REGULAR;
  }

  static size(path: StringView): i64 throws Error {
    let size = pathSize(path.data as usize, path.len as usize);
    if (size < (0 as i64)) throw Error.fromErrno(-size as i32);
    return size;
  }

  static remove(path: StringView): void throws Error {
    let n = unlinkPath(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static readAll(path: StringView): StringView throws Error {
    let file = try File.open(path);
    return try readToEnd(file);
  }

  static writeAll(path: StringView, data: StringView): void throws Error {
    let file = try File.create(path);
    try writeAll(file, data);
    try file.close();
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

  seek(offset: i64, whence: i32): i64 throws Error {
    let position = seekDescriptor(this.descriptor as i32, offset, whence);
    if (position < (0 as i64)) throw Error.fromErrno(-position as i32);
    return position;
  }

  position(): i64 throws Error {
    return try this.seek(0 as i64, SEEK_CURRENT);
  }

  rewind(): i64 throws Error {
    return try this.seek(0 as i64, SEEK_START);
  }

  close(): void throws Error {
    if ((this.descriptor as i32) < 0) return;
    let fd = this.descriptor as i32;
    this.descriptor = INVALID_DESCRIPTOR;
    let n = closeDescriptor(fd);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }
}

export class Directory {
  static exists(path: StringView): bool {
    return pathKind(path.data as usize, path.len as usize) == FILE_KIND_DIRECTORY;
  }

  static create(path: StringView): void throws Error {
    let n = makeDirectory(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static createAll(path: StringView): void throws Error {
    if (path.len <= 0 || Directory.exists(path)) return;
    for (let i: isize = 1; i < path.len; i += 1) {
      if (path.data[i] == '/') {
        let prefix = path.slice(0, i);
        if (!Directory.exists(prefix)) try Directory.create(prefix);
      }
    }
    if (!Directory.exists(path)) try Directory.create(path);
  }

  static remove(path: StringView): void throws Error {
    let n = removeDirectory(path.data as usize, path.len as usize);
    if (n < 0) throw Error.fromNegativeErrno(n);
  }

  static removeAll(path: StringView): void throws Error {
    if (!File.exists(path)) return;
    if (!Directory.exists(path)) {
      try File.remove(path);
      return;
    }
    let entries = try Directory.read(path);
    for (let i: isize = 0; i < entries.len; i += 1) {
      let entry = entries.get(i);
      let child = Path.join(path, entry.name);
      if (entry.isDirectory) try Directory.removeAll(child);
      else try File.remove(child);
    }
    try Directory.remove(path);
  }

  static read(path: StringView): Vector<DirectoryEntry> throws Error {
    let fd = openDirectory(path.data as usize, path.len as usize);
    if (fd < 0) throw Error.fromNegativeErrno(fd);
    defer closeDescriptor(fd);
    let result = new Vector<DirectoryEntry>(16);
    let mark = scratchMark();
    let bufCap: usize = 8192;
    let buf = scratchAlloc(bufCap);
    let cookie: i64 = 0 as i64;
    while (true) {
      let used = readDirectoryRaw(fd, buf, bufCap, cookie);
      if (used < 0) {
        scratchReset(mark);
        throw Error.fromNegativeErrno(used);
      }
      if (used == 0) break;
      let pos: usize = 0;
      let end = used as usize;
      let progressed = false;
      while (pos + 24 <= end) {
        let nextCookie = readLittleEndianI64(buf + pos);
        let nameLen = readLittleEndianU32(buf + pos + 16) as usize;
        let kind = ((buf + pos + 20) as u8*)[0] as i32;
        if (nameLen > bufCap - 24) {
          scratchReset(mark);
          throw Error.new(ERROR_KIND_OTHER, 0);
        }
        if (pos + 24 + nameLen > end) break;
        let namePtr = (buf + pos + 24) as u8*;
        let isDot = nameLen == 1 && namePtr[0] == '.';
        let isDotDot = nameLen == 2 && namePtr[0] == '.' && namePtr[1] == '.';
        if (!isDot && !isDotDot) {
          let nameBuf = alloc(nameLen + 1);
          copyBytes(nameBuf, buf + pos + 24, nameLen);
          (nameBuf as u8*)[nameLen] = 0u8;
          result.push(DirectoryEntry {
            name: StringView.new(nameBuf, nameLen as isize),
            isDirectory: kind == FILE_KIND_DIRECTORY
          });
        }
        cookie = nextCookie;
        pos = pos + (24 as usize) + nameLen;
        progressed = true;
      }
      if (!progressed) {
        scratchReset(mark);
        throw Error.new(ERROR_KIND_OTHER, 0);
      }
    }
    scratchReset(mark);
    return result;
  }
}
