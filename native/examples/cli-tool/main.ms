// SPDX-License-Identifier: AGPL-3.0-or-later
// Parses CLI arguments, counts lines and word frequencies with HashMap, and prints a summary.
import { args } from "@modelscript/std/sys";

function isSpace(ch: u8): bool {
  return ch == 32u8 || ch == 9u8 || ch == 10u8 || ch == 13u8;
}

function countText(text: String, counts: HashMap<String, i32>): i32 {
  let lines = 1 if text.len > 0 else 0;
  let words = 0;
  let inWord = false;
  let wordStart: isize = 0;

  for (let i: isize = 0; i < text.len; i += 1) {
    let ch = 0u8;
    unsafe {
      ch = text.data[i];
    }
    if (ch == 10u8) lines += 1;
    if (isSpace(ch)) {
      if (inWord) {
        let w = text.slice(wordStart, i);
        counts.put(w, counts.getOr(w, 0) + 1);
        words += 1;
        inWord = false;
      }
    } else if (!inWord) {
      wordStart = i;
      inWord = true;
    }
  }
  if (inWord) {
    let w = text.slice(wordStart, text.len);
    counts.put(w, counts.getOr(w, 0) + 1);
    words += 1;
  }

  println("lines=" + format(lines) + " words=" + format(words) + " unique=" + format(counts.len as i32));
  return words;
}

export function main(): i32 {
  let cliArgs = args();
  let sample = "modelscript compiles fast\nmodelscript verifies safety";
  let input = sample;
  if (cliArgs.len > 0) {
    let joined = "";
    for (let i: isize = 0; i < cliArgs.len; i += 1) {
      if (i > 0) joined = joined + " ";
      joined = joined + cliArgs[i];
    }
    input = joined;
  }

  let counts: HashMap<String, i32> = {};
  let total = countText(input, counts);
  let top = counts.getOr("modelscript", 0);
  if (top > 0) {
    println("count(modelscript)=" + format(top));
  }
  return 0 if total >= 0 else 1;
}
