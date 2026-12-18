// SPDX-License-Identifier: AGPL-3.0-or-later
// Adversarial regression tests for compile-time reactive lowering (`signal`, `derived`, `effect`).

enum OptI32 {
  None,
  Some(i32),
}

struct KBox {
  k: i32;
}

function maybeFail(fail: bool): i32 throws i32 {
  if (fail) throw 77;
  return 11;
}

export function test_reactive_for_step_updates_derived_and_effect(): i32 {
  signal s = 0;
  derived d = s * 10;
  let runs = 0;
  let last = -1;
  let sumD = 0;
  effect {
    runs += 1;
    last = d;
    sumD += d;
  }

  // Initial: s=0, d=0, runs=1, last=0, sumD=0
  if (d != 0) return 1;
  if (runs != 1) return 2;
  if (last != 0) return 3;
  if (sumD != 0) return 4;

  // For.right (`s++`) must update derived `d` and fire `effect` on EVERY iteration.
  for (; s < 5; s++) {
    if (s == 2) continue;
  }
  // Iterations update s: 1, 2, 3, 4, 5 => d: 10, 20, 30, 40, 50 => sumD = 150, runs = 1 + 5 = 6
  if (s != 5) return 5;
  if (d != 50) return 6;
  if (runs != 6) return 7;
  if (last != 50) return 8;
  if (sumD != 150) return 9;
  return 0;
}

export function test_reactive_inner_block_tracks_outer_signal(): i32 {
  signal a = 1;
  derived dOuter = a * 2;
  let order = 0;
  let outerLast = 0;
  effect {
    outerLast = dOuter;
    order = order * 10 + 1;
  }

  if (dOuter != 2) return 1;
  if (order != 1 || outerLast != 2) return 2;

  {
    derived dInner = dOuter + a;
    let innerLast = 0;
    effect {
      order = order * 10 + 2;
      innerLast = dInner;
    }

    if (dInner != 3) return 3;
    if (innerLast != 3) return 4;
    if (order != 12) return 5;

    // Writing outer `a` inside inner block must update outer derived -> inner derived -> outer effect -> inner effect.
    a = 5;
    if (dOuter != 10) return 6;
    if (dInner != 15) return 7;
    if (innerLast != 15 || outerLast != 10) return 8;
    if (order != 1212) return 9;

    // Inner signal must not collide with outer signal IDs or trigger outer effects.
    signal b = 100;
    derived dBoth = a + b;
    b = 200;
    if (dBoth != 205) return 10;
    if (order != 1212) return 11;
  }

  // Outside the inner block, only outer derived/effect should fire.
  a = 6;
  if (dOuter != 12) return 12;
  if (order != 12121 || outerLast != 12) return 13;
  return 0;
}

export function test_reactive_hygiene_no_variable_capture(): i32 {
  // Case 1: inner `let k = 999` must NOT be captured by outer `derived d = s + k`
  signal s = 1;
  let k = 10;
  derived d = s + k;
  let lastLog = 0;
  effect {
    lastLog = d;
  }
  if (d != 11 || lastLog != 11) return 1;

  {
    let k = 999;
    s = 2;
    if (k != 999) return 2;
  }
  if (d != 12) return 3;
  if (lastLog != 12) return 4;
  if (k != 10) return 5;

  // Case 2: inner `let d2 = 0` must NOT be captured by outer `derived d2 = s2 * 2`
  signal s2 = 1;
  derived d2 = s2 * 2;
  {
    let d2 = 0;
    d2 = 7;
    s2 = 5;
    if (d2 != 7) return 6;
  }
  if (d2 != 10) return 7;

  // Case 3: `for (let m = ...)` must NOT be captured by outer `derived d3 = s3 + m`
  signal s3 = 1;
  let m = 10;
  derived d3 = s3 + m;
  let loopSum = 0;
  for (let m = 0; m < 3; m += 1) {
    s3 += 1;
    loopSum += m;
  }
  if (loopSum != 3) return 8;
  if (d3 != 14) return 9;

  // Case 4: inner `let last4 = 555` must NOT capture outer effect write `last4 = s4 * 3`
  signal s4 = 1;
  let last4 = 0;
  effect {
    last4 = s4 * 3;
  }
  {
    let last4 = 555;
    s4 = 4;
    if (last4 != 555) return 10;
  }
  if (last4 != 12) return 11;

  // Case 5: inner `let k = k + 5`, struct literal `{ k: k }` field-name hygiene, and double same-block shadow
  signal s5 = 1;
  let k5 = 10;
  derived d5 = s5 + k5;
  {
    let k5 = k5 + 5;
    let firstK5 = k5;
    let k5 = 200;
    let box = KBox { k: k5 };
    s5 = 3;
    if (firstK5 != 15) return 12;
    if (box.k != 200) return 13;
  }
  if (d5 != 13 || k5 != 10) return 14;

  // Case 6: inner `derived` shadowing outer `derived` updates both cleanly
  signal s6 = 1;
  derived d6 = s6 * 2;
  {
    derived d6 = s6 * 3;
    s6 = 5;
    if (d6 != 15) return 15;
  }
  if (d6 != 10) return 16;
  return 0;
}

export function test_reactive_short_circuit_ternary_and_catch(): i32 {
  signal s = 1;
  derived d = s * 10;
  let runs = 0;
  let last = 0;
  effect {
    runs += 1;
    last = d;
  }
  if (runs != 1 || last != 10) return 1;

  // Unevaluated short-circuit / ternary / catch branches MUST NOT fire effects.
  let r1 = false && ((s = 2) > 0);
  if (r1 || s != 1 || d != 10 || runs != 1 || last != 10) return 2;

  let r2 = true || ((s = 2) > 0);
  if (!r2 || s != 1 || d != 10 || runs != 1 || last != 10) return 3;

  let t1 = 1 if true else (s = 2);
  if (t1 != 1 || s != 1 || d != 10 || runs != 1 || last != 10) return 4;

  let t2 = (s = 2) if false else 9;
  if (t2 != 9 || s != 1 || d != 10 || runs != 1 || last != 10) return 5;

  let c1 = maybeFail(false) catch (s = 2);
  if (c1 != 11 || s != 1 || d != 10 || runs != 1 || last != 10) return 6;

  // Evaluated branches MUST update derived and fire effects.
  let r3 = true && ((s = 2) > 0);
  if (!r3 || s != 2 || d != 20 || runs != 2 || last != 20) return 7;

  let r4 = false || ((s = 3) > 0);
  if (!r4 || s != 3 || d != 30 || runs != 3 || last != 30) return 8;

  let t3 = 1 if false else (s = 4);
  if (t3 != 4 || s != 4 || d != 40 || runs != 4 || last != 40) return 9;

  let t4 = (s = 5) if true else 1;
  if (t4 != 5 || s != 5 || d != 50 || runs != 5 || last != 50) return 10;

  let c2 = maybeFail(true) catch (s = 6);
  if (c2 != 6 || s != 6 || d != 60 || runs != 6 || last != 60) return 11;

  // LHS of `&&` updates `d` before RHS reads `d`.
  let r5 = ((s = 7) > 0) && (d == 70);
  if (!r5 || s != 7 || d != 70 || runs != 7 || last != 70) return 12;

  // Compound `*=` inside unevaluated vs evaluated short-circuit branches.
  let r6 = false && ((s *= 2) > 0);
  if (r6 || s != 7 || d != 70 || runs != 7) return 13;
  let r7 = true && ((s *= 2) > 0);
  if (!r7 || s != 14 || d != 140 || runs != 8 || last != 140) return 14;

  // Expression-level `switch`: unevaluated arm MUST NOT fire effects; evaluated arm MUST fire.
  let sw1 = switch (OptI32.None) {
    OptI32.Some(v) => (s = v),
    OptI32.None => 99,
  };
  if (sw1 != 99 || s != 14 || runs != 8) return 15;
  let sw2 = switch (OptI32.Some(9)) {
    OptI32.Some(v) => (s = v),
    OptI32.None => 99,
  };
  if (sw2 != 9 || s != 9 || d != 90 || runs != 9 || last != 90) return 16;

  // `catch (e) { ... }` block expression and `try/catch` statement: no spurious fire on success.
  let cb1 = maybeFail(false) catch (e) { s = e; };
  if (cb1 != 11 || s != 9 || runs != 9) return 17;
  try {
    let _ok = maybeFail(false);
  } catch (e) {
    s = e;
  }
  if (s != 9 || runs != 9) return 18;
  try {
    let _fail = maybeFail(true);
  } catch (e) {
    s = e;
  }
  if (s != 77 || d != 770 || runs != 10 || last != 770) return 19;

  // Signal writes in `if` condition and `for` init propagate cleanly.
  if ((s = 3) > 0) {
    if (d != 30 || runs != 11) return 20;
  }
  for (s = 1; s < 3; s++) {}
  // s=1 (runs=12), s=2 (runs=13), s=3 (runs=14), d=30
  if (s != 3 || d != 30 || runs != 14) return 21;
  return 0;
}

export function test_reactive_shadowing_in_effect_for_try_match(): i32 {
  signal s = 1;
  derived d = s * 2;
  let sum = 0;
  // Loop variable `d` inside `effect` shadows outer `derived d` (must NOT emit derived-assign error).
  effect {
    let _dep = s;
    for (let d = 0; d < 3; d += 1) {
      sum += d;
    }
  }
  if (sum != 3) return 1;
  s = 2;
  if (sum != 6) return 2;
  if (d != 4) return 3;

  // Same-block `let x` shadowing `signal x` must stop triggering outer `x`'s effect.
  signal x = 1;
  let xRuns = 0;
  effect {
    let _v = x;
    xRuns += 1;
  }
  if (xRuns != 1) return 4;
  let x = 99;
  x = 100;
  if (x != 100) return 5;
  if (xRuns != 1) return 6;

  // `catch (d)` shadows outer `derived d`.
  let caughtVal = 0;
  try {
    let _v = maybeFail(true);
  } catch (d) {
    d = d + 1;
    caughtVal = d;
  }
  if (caughtVal != 78) return 7;
  if (d != 4) return 8;

  // `switch` pattern binding shadows outer `derived d` (and outer `d` still updates cleanly when `s` changes).
  let mVal = 0;
  let opt = OptI32.Some(5);
  switch (opt) {
    OptI32.Some(d) => {
      d = d + 10;
      s = 3;
      mVal = d;
    }
    OptI32.None => {
      mVal = -1;
    }
  }
  if (mVal != 15) return 9;
  if (d != 6) return 10;

  // `for (let d in 1..=3)` shadows outer `derived d` (and outer `d` still updates cleanly when `s` changes).
  let rangeSum = 0;
  for (let d in 1..=3) {
    rangeSum += d;
    s += 1;
  }
  if (rangeSum != 6) return 11;
  if (d != 12) return 12;
  return 0;
}

export function test_reactive_cascading_effects_and_cycle_guard(): i32 {
  // Order 1: `dB` and `effB` declared before `effect { sigB = sigA * 10; }`
  signal sigA = 1;
  signal sigB = 0;
  derived dB = sigB + 1;
  let bRuns = 0;
  let lastDB = 0;
  effect {
    bRuns += 1;
    lastDB = dB;
  }
  effect {
    sigB = sigA * 10;
  }
  if (sigB != 10) return 1;
  if (dB != 11) return 2;
  if (bRuns != 2) return 3;
  if (lastDB != 11) return 4;

  sigA = 3;
  if (sigB != 30) return 5;
  if (dB != 31) return 6;
  if (bRuns != 3) return 7;
  if (lastDB != 31) return 8;

  // Order 2: `effect { sigB2 = sigA2 * 10; }` declared before `derived dB2 = sigB2 + 1`
  signal sigA2 = 2;
  signal sigB2 = 0;
  effect {
    sigB2 = sigA2 * 10;
  }
  derived dB2 = sigB2 + 1;
  let bRuns2 = 0;
  let lastDB2 = 0;
  effect {
    bRuns2 += 1;
    lastDB2 = dB2;
  }
  if (sigB2 != 20) return 9;
  if (dB2 != 21) return 10;
  if (bRuns2 != 1) return 11;
  if (lastDB2 != 21) return 12;

  sigA2 = 4;
  if (sigB2 != 40) return 13;
  if (dB2 != 41) return 14;
  if (bRuns2 != 2) return 15;
  if (lastDB2 != 41) return 16;

  // Mutual cycle guard: A -> B -> A terminates cleanly without infinite re-triggering.
  signal c1 = 1;
  signal c2 = 0;
  effect {
    c2 = c1 + 10;
  }
  effect {
    c1 = c2 + 100;
  }
  c1 = 5;
  if (c2 != 15) return 17;
  if (c1 != 115) return 18;

  // Self-mutating effect must keep derived consistent without infinite self-retriggering.
  signal selfSig = 1;
  derived selfDer = selfSig * 2;
  let selfRuns = 0;
  effect {
    selfRuns += 1;
    if (selfSig < 10) {
      selfSig = selfSig + 1;
    }
  }
  // Initial run: selfSig 1 -> 2, selfDer -> 4, selfRuns == 1
  if (selfSig != 2 || selfDer != 4 || selfRuns != 1) return 19;
  selfSig = 5;
  // Triggered once: selfSig 5 -> 6, selfDer -> 12, selfRuns == 2 (no infinite loop)
  if (selfSig != 6 || selfDer != 12 || selfRuns != 2) return 20;
  return 0;
}
