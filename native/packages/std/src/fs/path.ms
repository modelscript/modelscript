// SPDX-License-Identifier: AGPL-3.0-or-later
// Lexical, `/`-separated path helpers over `String` (no filesystem access).
import { Vector } from "@modelscript/std/coll/vector";
import { ASCII_DOT, ASCII_SLASH } from "@modelscript/std/text/ascii";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export class Path {
  private static lastSeparator(path: String): isize {
    let i = path.len - 1;
    while (i >= 0) {
      if (path.data[i] == ASCII_SLASH) return i;
      i -= 1;
    }
    return -1;
  }

  private static extensionDot(name: String): isize {
    let i = name.len - 1;
    while (i > 0) {
      if (name.data[i] == ASCII_DOT) return i;
      i -= 1;
    }
    return -1;
  }

  // Joins with exactly one `/` between the parts; an absolute `tail` replaces `head`.
  static join(head: String, tail: String): String {
    if (head.len == 0) return tail;
    if (tail.len > 0 && tail.data[0] == ASCII_SLASH) return tail;
    let buffer = new ByteBuffer(head.len + tail.len + 2);
    buffer.writeView(head);
    if (head.data[head.len - 1] != ASCII_SLASH) buffer.writeByte(ASCII_SLASH as i32);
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
    if (extView.len > 0 && extView.data[0] == ASCII_DOT) {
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

  static isAbsolute(path: String): bool {
    return path.len > 0 && path.data[0] == ASCII_SLASH;
  }

  static isRelative(path: String): bool {
    return !Path.isAbsolute(path);
  }

  // Splits `path` into non-empty `/`-separated segments (ignoring leading, trailing, and repeated `/`).
  static split(path: String): Vector<String> {
    let parts = new Vector<String>(8);
    let i: isize = 0;
    while (i < path.len) {
      while (i < path.len && path.data[i] == ASCII_SLASH) i += 1;
      if (i >= path.len) break;
      let start = i;
      while (i < path.len && path.data[i] != ASCII_SLASH) i += 1;
      parts.push(path.slice(start, i));
    }
    return parts;
  }

  // Converts a Windows-style path (`\`, optional `\\?\` or `\\?\UNC\` prefix) to `/`-separated form.
  static fromWindows(path: String): String {
    let start: isize = 0;
    let isUnc = false;
    if (path.len >= 4 && path.data[0] == 92u8 && path.data[1] == 92u8 && path.data[2] == 63u8 && path.data[3] == 92u8) {
      if (path.len >= 8
          && (path.data[4] == 'U' || path.data[4] == 'u')
          && (path.data[5] == 'N' || path.data[5] == 'n')
          && (path.data[6] == 'C' || path.data[6] == 'c')
          && path.data[7] == 92u8) {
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
      let b = path.data[i];
      if (b == 92u8) buf.writeByte(ASCII_SLASH as i32);
      else buf.writeByte(b as i32);
    }
    return buf.toView();
  }

  // Lexically collapses repeated `/`, `.`, and `..` segments.
  static normalize(path: String): String {
    let abs = Path.isAbsolute(path);
    let raw = Path.split(path);
    let stack = new Vector<String>(raw.len if raw.len > 4 else 4);
    for (let i: isize = 0; i < raw.len; i += 1) {
      let seg = raw.get(i);
      if (seg.len == 1 && seg.data[0] == ASCII_DOT) continue;
      if (seg.len == 2 && seg.data[0] == ASCII_DOT && seg.data[1] == ASCII_DOT) {
        if (stack.len > 0) {
          let top = stack.get(stack.len - 1);
          let topIsDotDot = top.len == 2 && top.data[0] == ASCII_DOT && top.data[1] == ASCII_DOT;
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
      return "/" if abs else ".";
    }
    let buf = new ByteBuffer(path.len + 2);
    if (abs) buf.writeByte(ASCII_SLASH as i32);
    for (let i: isize = 0; i < stack.len; i += 1) {
      if (i > 0) buf.writeByte(ASCII_SLASH as i32);
      buf.writeView(stack.get(i));
    }
    return buf.toView();
  }
}
