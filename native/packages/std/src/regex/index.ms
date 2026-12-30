// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-time Thompson NFA / PikeVM regular expression namespace barrel (`@modelscript/std/regex`).
//
// Supported syntax:
//   - Literals, `.` (any byte except `\n`, or any byte under `(?s)`)
//   - Greedy & lazy quantifiers: `*`, `+`, `?`, `*?`, `+?`, `??`, `{m}`, `{m,}`, `{m,n}`
//   - Alternation `|`, capturing groups `(...)`, and non-capturing groups `(?:...)`
//   - Flags & inline flags: `RegexFlags`, `(?i)`, `(?m)`, `(?s)`, `(?-i)`, `(?-m)`, `(?-s)`, `(?flags:...)`
//   - Character classes: `[abc]`, `[a-z]`, `[^...]`
//   - Unicode property classes: `\p{L}`, `\p{N}`, `\p{Z}`, `\P{L}`, `\P{N}`, `\P{Z}`
//   - Anchors & boundaries: `^`, `$`, `\b`, `\B`
//   - Escapes: `\d`, `\D`, `\w`, `\W`, `\s`, `\S`, `\n`, `\r`, `\t`, and escaped metacharacters
export {
  CharClass,
  CodepointRange,
  CompiledNfa,
  MAX_CAPTURE_GROUPS,
  NfaState,
  RegexFlags,
  Utf8CharClass,
  compileNfa,
  compileNfaWithFlags,
} from "./compiler";
export {
  Regex,
  RegexMatch,
  compileRegex,
} from "./nfa";
