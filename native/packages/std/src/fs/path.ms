// SPDX-License-Identifier: AGPL-3.0-or-later
// Lexical, `/`-separated path helpers over `StringView` (no filesystem access).
import { ASCII_DOT, ASCII_SLASH } from "@modelscript/std/text/ascii";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";

export class Path {
  private static lastSeparator(path: StringView): isize {
    let i = path.len - 1;
    while (i >= 0) {
      if (path.data[i] == ASCII_SLASH) return i;
      i -= 1;
    }
    return -1;
  }

  // Joins with exactly one `/` between the parts; an absolute `tail` replaces `head`.
  static join(head: StringView, tail: StringView): StringView {
    if (head.len == 0) return tail;
    if (tail.len > 0 && tail.data[0] == ASCII_SLASH) return tail;
    let buffer = new ByteBuffer(head.len + tail.len + 2);
    buffer.writeView(head);
    if (head.data[head.len - 1] != ASCII_SLASH) buffer.writeByte(ASCII_SLASH as i32);
    buffer.writeView(tail);
    return buffer.toView();
  }

  // Everything before the last `/` (`""` when there is none, `"/"` for a root-level entry).
  static parent(path: StringView): StringView {
    let sep = Path.lastSeparator(path);
    if (sep < 0) return path.slice(0, 0);
    if (sep == 0) return path.slice(0, 1);
    return path.slice(0, sep);
  }

  static fileName(path: StringView): StringView {
    let sep = Path.lastSeparator(path);
    return path.slice(sep + 1, path.len);
  }

  // Extension of the file name without the dot (`""` when absent or for dotfiles).
  static extension(path: StringView): StringView {
    let name = Path.fileName(path);
    let i = name.len - 1;
    while (i > 0) {
      if (name.data[i] == ASCII_DOT) return name.slice(i + 1, name.len);
      i -= 1;
    }
    return name.slice(name.len, name.len);
  }

  static isAbsolute(path: StringView): bool {
    return path.len > 0 && path.data[0] == ASCII_SLASH;
  }
}
