// SPDX-License-Identifier: AGPL-3.0-or-later
// Regex assertion helper (`assertMatches`) kept separate from `test/assert` so Stage-0 bootstrap
// tests can import `test/assert` without pulling in `@modelscript/std/regex`.
import { Regex } from "@modelscript/std/regex";
import { String } from "@modelscript/std/text/string";

// Returns 0 if `pattern` compiles and matches anywhere in `text`, otherwise 1.
export function assertMatches(text: String, pattern: String): i32 {
  let re = Regex.compile(pattern) catch (_e) {
    return 1;
  };
  if (re.isMatch(text)) return 0;
  return 1;
}
