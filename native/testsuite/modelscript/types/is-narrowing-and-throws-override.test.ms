// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `is` flow-sensitive type narrowing (including early-return and Animal? nullable narrowing)
// and virtual `throws` base methods overridden by throwing and non-throwing subclass methods.
import { Error, ERROR_KIND_INVALID_INPUT } from "@modelscript/std/core/error";

class Animal {
  public weight: i32;

  constructor(weight: i32) {
    this.weight = weight;
  }

  public speak(): i32 {
    return 10;
  }
}

class Dog extends Animal {
  public barks: i32;

  constructor(weight: i32, barks: i32) {
    super(weight);
    this.barks = barks;
  }

  public override speak(): i32 {
    return 20 + this.barks;
  }

  public barkScore(): i32 {
    return this.weight + this.barks * 10;
  }
}

class Cat extends Animal {
  public lives: i32;

  constructor(weight: i32, lives: i32) {
    super(weight);
    this.lives = lives;
  }

  public override speak(): i32 {
    return 30 + this.lives;
  }
}

function readDogBarksIf(a: Animal): i32 {
  if (a is Dog) {
    return a.barks + a.barkScore();
  }
  return -1;
}

function readDogEarlyReturn(a: Animal): i32 {
  if (!(a is Dog)) return -2;
  return a.barks + a.speak();
}

function readDogElseReturn(a: Animal): i32 {
  if (a is Dog) {
    let w = a.weight;
    if (w < 0) return -9;
  } else {
    return -3;
  }
  return a.barks * 2;
}

function readOptDog(optA: Animal?): i32 {
  if (optA is Dog) {
    return optA.barks + optA.barkScore();
  }
  return -4;
}

function readOptDogEarlyReturn(optA: Animal?): i32 {
  if (!(optA is Dog)) {
    return -5;
  }
  return optA.barks;
}

export function test_is_flow_narrowing(): i32 {
  let d: Animal = new Dog(5, 3);
  let c: Animal = new Cat(4, 9);

  // `if (a is Dog) { ... a.barks ... }` without any cast
  if (readDogBarksIf(d) != 38) return 1;
  if (readDogBarksIf(c) != -1) return 2;

  // `if (!(a is Dog)) return ...; ... a.barks ...` early-return narrowing
  if (readDogEarlyReturn(d) != 26) return 3;
  if (readDogEarlyReturn(c) != -2) return 4;

  // `if (a is Dog) { ... } else { return ...; } ... a.barks ...`
  if (readDogElseReturn(d) != 6) return 5;
  if (readDogElseReturn(c) != -3) return 6;

  // `Animal?` nullable variable with `if (optA is Dog)`
  let optNull: Animal? = null;
  let optCat: Animal? = c;
  let optDog: Animal? = d;
  if (readOptDog(optNull) != -4) return 7;
  if (readOptDog(optCat) != -4) return 8;
  if (readOptDog(optDog) != 38) return 9;
  if (readOptDogEarlyReturn(optNull) != -5) return 10;
  if (readOptDogEarlyReturn(optDog) != 3) return 11;

  // Short-circuit `&&` narrowing
  if (optDog is Dog && optDog.barks == 3) {
    // ok
  } else {
    return 12;
  }
  if (optNull is Dog && optNull.barks == 3) {
    return 13;
  }
  return 0;
}

class Calculator {
  public offset: i32;

  constructor(offset: i32) {
    this.offset = offset;
  }

  public compute(x: i32): i32 throws Error {
    if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 10);
    return x + this.offset;
  }

  public check(x: i32): void throws Error {
    if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 11);
  }
}

class ThrowingCalc extends Calculator {
  public scale: i32;

  constructor(offset: i32, scale: i32) {
    super(offset);
    this.scale = scale;
  }

  public override compute(x: i32): i32 throws Error {
    if (x == 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 20);
    return x * this.scale + this.offset;
  }

  public override check(x: i32): void throws Error {
    if (x == 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 21);
  }
}

class SafeCalc extends Calculator {
  constructor(offset: i32) {
    super(offset);
  }

  // Non-throwing override of throwing base method
  public override compute(x: i32): i32 {
    return x * 10 + this.offset;
  }

  public override check(x: i32): void {
    // Always succeeds
  }
}

function runCompute(c: Calculator, x: i32): i32 throws Error {
  let v = try c.compute(x);
  return v + 1;
}

function runCheck(c: Calculator, x: i32): i32 throws Error {
  try c.check(x);
  return 100;
}

export function test_virtual_throws_override(): i32 {
  let b: Calculator = new Calculator(5);
  let t: Calculator = new ThrowingCalc(5, 3);
  let s: Calculator = new SafeCalc(5);

  // Base method via virtual dispatch
  if ((try runCompute(b, 4) catch -1) != 10) return 1;
  let bErr = 0;
  try runCompute(b, -1) catch (e) { bErr = e.code; };
  if (bErr != 10) return 2;

  // Throwing override via virtual dispatch
  if ((try runCompute(t, 4) catch -1) != 18) return 3;
  let tErr = 0;
  try runCompute(t, 0) catch (e) { tErr = e.code; };
  if (tErr != 20) return 4;

  // Non-throwing override via virtual dispatch (even with negative input!)
  if ((try runCompute(s, -2) catch -1) != -14) return 5;
  if ((try runCompute(s, 3) catch -1) != 36) return 6;

  // Void throwing vs non-throwing virtual overrides
  if ((try runCheck(b, 1) catch -1) != 100) return 7;
  let vcErr = 0;
  try runCheck(t, 0) catch (e) { vcErr = e.code; };
  if (vcErr != 21) return 8;
  if ((try runCheck(s, -5) catch -1) != 100) return 9;

  return 0;
}
