// SPDX-License-Identifier: AGPL-3.0-or-later
// Glob pattern matching and recursive filesystem globbing (`@modelscript/std/fs/glob`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error } from "@modelscript/std/core/error";
import { Directory } from "@modelscript/std/fs/file";
import { Path } from "@modelscript/std/fs/path";
import { ASCII_SLASH } from "@modelscript/std/text/ascii";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

// Scans a `[...]` class starting at `pat[openIdx] == '['`.
// Returns index of the matching `]`, or `-1` if unclosed.
function findClassEnd(pat: String, openIdx: isize): isize {
  let i = openIdx + 1;
  if (i < pat.len && (strByteAt(pat, i) == '!' || strByteAt(pat, i) == '^')) {
    i += 1;
  }
  if (i < pat.len && strByteAt(pat, i) == ']') {
    i += 1;
  }
  while (i < pat.len) {
    if (strByteAt(pat, i) == ']') return i;
    i += 1;
  }
  return -1;
}

// Evaluates whether byte `ch` matches character class `pat[openIdx..=closeIdx]`.
function matchCharClass(pat: String, openIdx: isize, closeIdx: isize, ch: u8): bool {
  let i = openIdx + 1;
  let negated = false;
  if (i < closeIdx && (strByteAt(pat, i) == '!' || strByteAt(pat, i) == '^')) {
    negated = true;
    i += 1;
  }
  let matched = false;
  while (i < closeIdx) {
    let lo = strByteAt(pat, i);
    if (i + 2 < closeIdx && strByteAt(pat, i + 1) == '-') {
      let hi = strByteAt(pat, i + 2);
      if (ch >= lo && ch <= hi) matched = true;
      i += 3;
    } else {
      if (ch == lo) matched = true;
      i += 1;
    }
  }
  return !matched if negated else matched;
}

function globMatchAt(pat: String, text: String, pi: isize, ti: isize): bool {
  while (pi < pat.len) {
    let pc = strByteAt(pat, pi);
    if (pc == '*') {
      // Handle `**` (recursive wildcard spanning `/`).
      if (pi + 1 < pat.len && strByteAt(pat, pi + 1) == '*') {
        let nextPi = pi + 2;
        while (nextPi < pat.len && strByteAt(pat, nextPi) == '*') nextPi += 1;
        // `**/` matches zero directories, or any prefix ending at `/`.
        if (nextPi < pat.len && strByteAt(pat, nextPi) == ASCII_SLASH) {
          let afterSlash = nextPi + 1;
          if (globMatchAt(pat, text, afterSlash, ti)) return true;
          let scan = ti;
          while (scan < text.len) {
            if (strByteAt(text, scan) == ASCII_SLASH) {
              if (globMatchAt(pat, text, afterSlash, scan + 1)) return true;
            }
            scan += 1;
          }
          return false;
        }
        // Trailing or standalone `**` matches zero or more bytes including `/`.
        if (nextPi >= pat.len) return true;
        let scan = ti;
        while (scan <= text.len) {
          if (globMatchAt(pat, text, nextPi, scan)) return true;
          scan += 1;
        }
        return false;
      }
      // Single `*` matches zero or more non-`/` bytes.
      let nextPi = pi + 1;
      let scan = ti;
      while (true) {
        if (globMatchAt(pat, text, nextPi, scan)) return true;
        if (scan >= text.len || strByteAt(text, scan) == ASCII_SLASH) return false;
        scan += 1;
      }
    }
    if (ti >= text.len) return false;
    let tc = strByteAt(text, ti);
    if (pc == '?') {
      if (tc == ASCII_SLASH) return false;
      pi += 1;
      ti += 1;
      continue;
    }
    if (pc == '[') {
      let closeIdx = findClassEnd(pat, pi);
      if (closeIdx >= 0) {
        if (tc == ASCII_SLASH) return false;
        if (!matchCharClass(pat, pi, closeIdx, tc)) return false;
        pi = closeIdx + 1;
        ti += 1;
        continue;
      }
    }
    if (pc != tc) return false;
    pi += 1;
    ti += 1;
  }
  return ti == text.len;
}

// Matches `text` against a glob `pattern` supporting `*`, `?`, `**`, and `[abc]`/`[a-z]`/`[!a-z]`.
export function globMatch(pattern: String, text: String): bool {
  return globMatchAt(pattern, text, 0, 0);
}

// Recursively returns all file paths under `root` whose path relative to `root` matches `pattern`.
export function glob(root: String, pattern: String): Vector<String> throws Error {
  let files = Directory.walk(root);
  let out = new Vector<String>(8);
  let absPattern = Path.isAbsolute(pattern);
  for (let i: isize = 0; i < files.len; i += 1) {
    let full = files.get(i);
    let candidate = full;
    if (!absPattern && root.len > 0 && full.startsWith(root)) {
      let start = root.len;
      if (start < full.len && strByteAt(full, start) == ASCII_SLASH) start += 1;
      candidate = full.slice(start, full.len);
    }
    if (globMatch(pattern, candidate)) {
      out.push(full);
    }
  }
  return out;
}
