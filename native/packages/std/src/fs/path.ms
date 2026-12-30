// SPDX-License-Identifier: AGPL-3.0-or-later
// Lexical, `/`-separated path helpers over `String` (no filesystem access).
import { Vector } from "@modelscript/std/coll/vector";
import { ASCII_DOT, ASCII_SLASH } from "@modelscript/std/text/ascii";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

export class Path {
  private static lastSeparator(path: String): isize {
    let i = path.len - 1;
    while (i >= 0) {
      if (strByteAt(path, i) == ASCII_SLASH) return i;
      i -= 1;
    }
    return -1;
  }

  private static extensionDot(name: String): isize {
    let i = name.len - 1;
    while (i > 0) {
      if (strByteAt(name, i) == ASCII_DOT) return i;
      i -= 1;
    }
    return -1;
  }

  // Joins with exactly one `/` between the parts; an absolute `tail` replaces `head`.
  static join(head: String, tail: String): String {
    if (head.len == 0) return tail;
    if (tail.len > 0 && strByteAt(tail, 0) == ASCII_SLASH) return tail;
    let buffer = new ByteBuffer(head.len + tail.len + 2);
    buffer.writeView(head);
    if (strByteAt(head, head.len - 1) != ASCII_SLASH) buffer.writeByte(ASCII_SLASH as i32);
    buffer.writeView(tail);
    return buffer.toView();
  }

  // Everything before the last `/` (`""` when there is none, `"/"` for a root-level entry).
  static parent(path: String): String {
    let sep = Path.lastSeparator(path);
    if (sep < 0) return path.slice(0, 0);
    if (sep == 0) return path.slice(0, 1);
    return path.slice(0, sep);
  }

  static fileName(path: String): String {
    let sep = Path.lastSeparator(path);
    return path.slice(sep + 1, path.len);
  }

  // File name without its final extension (dotfiles like `.hidden` keep their full name).
  static stem(path: String): String {
    let name = Path.fileName(path);
    let dot = Path.extensionDot(name);
    if (dot < 0) return name;
    return name.slice(0, dot);
  }

  // Extension of the file name without the dot (`""` when absent or for dotfiles).
  static extension(path: String): String {
    let name = Path.fileName(path);
    let dot = Path.extensionDot(name);
    if (dot < 0) return name.slice(name.len, name.len);
    return name.slice(dot + 1, name.len);
  }

  // Returns `path` with its extension replaced by `ext` (leading `.` optional; empty removes extension).
  static withExtension(path: String, ext: String): String {
    let sep = Path.lastSeparator(path);
    let name = path.slice(sep + 1, path.len);
    if (name.len == 0) return path;
    let dot = Path.extensionDot(name);
    let baseEnd = (sep + 1 + dot) if dot >= 0 else path.len;
    let extView = ext;
    if (extView.len > 0 && strByteAt(extView, 0) == ASCII_DOT) {
      extView = extView.slice(1, extView.len);
    }
    let buf = new ByteBuffer(baseEnd + extView.len + 2);
    buf.writeView(path.slice(0, baseEnd));
    if (extView.len > 0) {
      buf.writeByte(ASCII_DOT as i32);
      buf.writeView(extView);
    }
    return buf.toView();
  }

  static isWindowsDrivePath(path: String): bool {
    if (path.len < 3) return false;
    let c = strByteAt(path, 0);
    let isAlpha = (c >= 65u8 && c <= 90u8) || (c >= 97u8 && c <= 122u8);
    if (!isAlpha) return false;
    if (strByteAt(path, 1) != 58u8) return false;
    let sep = strByteAt(path, 2);
    return sep == ASCII_SLASH || sep == 92u8;
  }

  static isAbsolute(path: String): bool {
    if (path.len <= 0) return false;
    let first = strByteAt(path, 0);
    if (first == ASCII_SLASH || first == 92u8) return true;
    return Path.isWindowsDrivePath(path);
  }

  static isRelative(path: String): bool {
    return !Path.isAbsolute(path);
  }

  // Splits `path` into non-empty `/`-separated segments (ignoring leading, trailing, and repeated `/`).
  static split(path: String): Vector<String> {
    let parts = new Vector<String>(8);
    let i: isize = 0;
    while (i < path.len) {
      while (i < path.len && strByteAt(path, i) == ASCII_SLASH) i += 1;
      if (i >= path.len) break;
      let start = i;
      while (i < path.len && strByteAt(path, i) != ASCII_SLASH) i += 1;
      parts.push(path.slice(start, i));
    }
    return parts;
  }

  // Converts a Windows-style path (`\`, optional `\\?\` or `\\?\UNC\` prefix) to `/`-separated form.
  static fromWindows(path: String): String {
    let start: isize = 0;
    let isUnc = false;
    if (path.len >= 4 && strByteAt(path, 0) == 92u8 && strByteAt(path, 1) == 92u8 && strByteAt(path, 2) == 63u8 && strByteAt(path, 3) == 92u8) {
      if (path.len >= 8
          && (strByteAt(path, 4) == 'U' || strByteAt(path, 4) == 'u')
          && (strByteAt(path, 5) == 'N' || strByteAt(path, 5) == 'n')
          && (strByteAt(path, 6) == 'C' || strByteAt(path, 6) == 'c')
          && strByteAt(path, 7) == 92u8) {
        start = 8;
        isUnc = true;
      } else {
        start = 4;
      }
    }
    let buf = new ByteBuffer(path.len - start + (2 if isUnc else 0));
    if (isUnc) {
      buf.writeByte(ASCII_SLASH as i32);
      buf.writeByte(ASCII_SLASH as i32);
    }
    for (let i: isize = start; i < path.len; i += 1) {
      let b = strByteAt(path, i);
      if (b == 92u8) buf.writeByte(ASCII_SLASH as i32);
      else buf.writeByte(b as i32);
    }
    return buf.toView();
  }

  // Lexically collapses repeated `/`, `.`, and `..` segments.
  static normalize(path: String): String {
    let hasDrive = Path.isWindowsDrivePath(path);
    let drivePrefix = path.slice(0, 2) if hasDrive else String.new(0, 0);
    let work = Path.fromWindows(path.slice(2, path.len)) if hasDrive else path;
    let abs = true if hasDrive else Path.isAbsolute(work);
    let raw = Path.split(work);
    let stack = new Vector<String>(raw.len if raw.len > 4 else 4);
    for (let i: isize = 0; i < raw.len; i += 1) {
      let seg = raw.get(i);
      if (seg.len == 1 && strByteAt(seg, 0) == ASCII_DOT) continue;
      if (seg.len == 2 && strByteAt(seg, 0) == ASCII_DOT && strByteAt(seg, 1) == ASCII_DOT) {
        if (stack.len > 0) {
          let top = stack.get(stack.len - 1);
          let topIsDotDot = top.len == 2 && strByteAt(top, 0) == ASCII_DOT && strByteAt(top, 1) == ASCII_DOT;
          if (!topIsDotDot) {
            stack.pop();
            continue;
          }
        }
        if (!abs) stack.push(seg);
        continue;
      }
      stack.push(seg);
    }
    if (stack.len == 0) {
      if (hasDrive) {
        let rootBuf = new ByteBuffer(4);
        rootBuf.writeView(drivePrefix);
        rootBuf.writeByte(ASCII_SLASH as i32);
        return rootBuf.toView();
      }
      return "/" if abs else ".";
    }
    let buf = new ByteBuffer(path.len + 4);
    if (hasDrive) {
      buf.writeView(drivePrefix);
      buf.writeByte(ASCII_SLASH as i32);
    } else if (abs) {
      buf.writeByte(ASCII_SLASH as i32);
    }
    for (let i: isize = 0; i < stack.len; i += 1) {
      if (i > 0) buf.writeByte(ASCII_SLASH as i32);
      buf.writeView(stack.get(i));
    }
    return buf.toView();
  }
}
