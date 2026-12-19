// SPDX-License-Identifier: AGPL-3.0-or-later
// Valid program exercising lint warnings under `--warn`:
//   - unused local variable (`unusedVal`)
//   - shadowed local variable (`x` in inner block)
//   - unreachable switch arm (`case Kind.Gamma:` after `default:`)
enum Kind {
  None = 0,
  Alpha = 1,
  Gamma = 2,
}

function classify(k: i32): i32 {
  switch (k) {
    case Kind.Alpha:
      return 1;
    default:
      return 0;
    case Kind.Gamma:
      return 2;
  }
}

export function main(): i32 {
  let unusedVal = 42;
  let _ignored = 7;
  let x = 1;
  let innerSum = 0;
  {
    let x = 2;
    innerSum = x;
  }
  let res = classify(Kind.Alpha) - 1;
  return res + (x - 1) + (innerSum - 2);
}
