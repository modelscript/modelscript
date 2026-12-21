// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --warn
// expect-stderr: warning: unreachable statement
// expect-stderr: warning: empty catch block
// expect-stderr: warning: floating-point equality comparison with '=='
// expect-stderr: warning: local variable 'neverMutated' is never reassigned; consider using 'const'
// expect-stderr: warning: redundant cast to the same type
// expect-stderr: warning: unused private field 'deadField'
// expect-stderr: warning: unused private method 'deadMethod'

class Sample {
  private deadField: i32;
  private liveField: i32;
  private _ignoredField: i32;

  constructor(v: i32) {
    this.liveField = v;
    this._ignoredField = 0;
  }

  private deadMethod(): i32 {
    return 1;
  }

  private liveMethod(): i32 {
    return this.liveField;
  }

  get(): i32 {
    return this.liveMethod();
  }
}

function deadAfterReturn(x: i32): i32 {
  return x;
  let afterRet = 1;
  return afterRet;
}

function emptyCatchCheck(flag: bool): i32 {
  try {
    if (flag) return 1;
  } catch (e) {
  }
  try {
    if (flag) return 2;
  } catch (_ok) {
  }
  return 0;
}

function floatEqCheck(a: f64, b: f64): bool {
  if (a == a) return false;
  if (a == 0.0) return false;
  return a == b;
}

function redundantCastCheck(n: i32): i32 {
  return n as i32;
}

export function main(): i32 {
  let neverMutated = 10;
  let _ignoredMut = 1;
  let mutated = 1;
  mutated += 1;

  const s = new Sample(1);
  let r = deadAfterReturn(s.get());
  r = r + emptyCatchCheck(false);
  if (floatEqCheck(1.5, 2.5)) {
    r = r + 1;
  }
  r = r + redundantCastCheck(neverMutated) + mutated;
  return r - (1 + 10 + 2);
}
