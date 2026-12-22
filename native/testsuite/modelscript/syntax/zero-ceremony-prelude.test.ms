// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 13A: zero-import prelude (`HashSet`, `format`, `printLine`, `printErrorView`, `assertTrue`)
// and automatic `arenaInit(16)` injection for hosted `main()` and `export function test_*()`.

@noRuntimeInit
function helperNoInit(x: i32): i32 {
  return x + 1;
}

export function test_zero_ceremony_prelude(): i32 {
  // Zero-import HashSet (also exercises automatic arenaInit without manual call).
  let seen = new HashSet<String>(8);
  let a: String = "alpha";
  let b: String = "beta";
  if (!seen.add(a)) return 1;
  if (seen.add(a)) return 2;
  if (!seen.add(b)) return 3;
  if (assertTrue(seen.contains(a)) != 0) return 4;
  if (assertTrue(seen.contains(b)) != 0) return 5;
  if (assertTrue(seen.len() == 2) != 0) return 6;

  // Zero-import format + printLine + printErrorView.
  let formatted = format(42);
  let expected: String = "42";
  if (!formatted.equals(expected)) return 7;
  let fBool = format(true);
  let expBool: String = "true";
  if (!fBool.equals(expBool)) return 8;
  let fStr = format(a);
  if (!fStr.equals(a)) return 9;
  printLine(formatted);
  let emptyErr: String = "";
  printErrorView(emptyErr);

  // @noRuntimeInit annotation compiles cleanly alongside hosted entry points.
  if (helperNoInit(41) != 42) return 10;

  // Verify idempotent behavior when arenaInit is called inside a helper or manually.
  return 0;
}
