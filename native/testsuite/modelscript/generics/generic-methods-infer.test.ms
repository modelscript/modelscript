// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic methods on non-generic and generic structs/classes with explicit and inferred type arguments.

struct Pair<A, B> {
  first: A;
  second: B;
}

struct Box<T> {
  value: T;

  pair<U>(other: U): Pair<T, U> {
    return Pair<T, U> { first: this.value, second: other };
  }

  castValue<U>(): U {
    return this.value as U;
  }

  map<U>(f: (T) => U): Box<U> {
    return Box<U> { value: f(this.value) };
  }
}

struct Converter {
  scale: i32;

  pair<U>(x: U): Pair<i32, U> {
    return Pair<i32, U> { first: this.scale, second: x };
  }

  castScaled<U>(x: i32): U {
    return (x * this.scale) as U;
  }

  id<U>(x: U): U {
    return x;
  }

  static wrap<U>(x: U): Box<U> {
    return Box<U> { value: x };
  }
}

export function test_non_generic_struct_generic_methods(): i32 {
  let c = Converter { scale: 3 };

  // Explicit type argument on instance method with `this`
  let f = c.castScaled<f64>(14);
  if (f != 42.0) return 1;

  // Inferred type argument on instance method with `this` (receiver skipped when matching args)
  let pi = c.pair(9);
  if (pi.first != 3 || pi.second != 9) return 2;

  let pf = c.pair(2.5);
  if (pf.first != 3 || pf.second != 2.5) return 3;

  // Explicit type argument on non-`this` instance method
  if (c.id<i32>(77) != 77) return 4;
  // Inferred type argument on non-`this` instance method
  if (c.id(8.5) != 8.5) return 5;

  // Static generic method: explicit and inferred
  let b1 = Converter.wrap<i32>(11);
  if (b1.value != 11) return 6;
  let b2 = Converter.wrap(3.25);
  if (b2.value != 3.25) return 7;

  return 0;
}

export function test_generic_struct_generic_methods(): i32 {
  let bi = Box<i32> { value: 21 };

  // Explicit type argument on generic struct method
  let bf = bi.castValue<f64>();
  if (bf != 21.0) return 1;

  // Inferred type argument on generic struct method
  let p1 = bi.pair(4.5);
  if (p1.first != 21 || p1.second != 4.5) return 2;

  let bs = Box<f64> { value: 1.5 };
  let p2 = bs.pair(99);
  if (p2.first != 1.5 || p2.second != 99) return 3;

  // Explicit type argument with closure on generic struct method
  let mapped = bi.map<f64>((x: i32): f64 => (x as f64) * 2.0);
  if (mapped.value != 42.0) return 4;

  // Inferred type argument with closure on generic struct method
  let mapped2 = bi.map((x: i32): i32 => x * 2);
  if (mapped2.value != 42) return 5;

  return 0;
}
