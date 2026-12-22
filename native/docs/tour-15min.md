# ModelScript Native in 15 Minutes

A progressive tour of modern ModelScript (`msc`) — zero GC, zero ceremony, and optional formal verification and physical units.

## 0–2 min: Hello World (Zero Imports)

Hosted `main()` automatically initializes the arena allocator (`arenaInit(16)`). Common helpers like `String`, `Vector`, `HashMap`, `HashSet`, `Error`, `println`, `eprintln`, `format`, and `assertTrue` are available without imports.

```ms
// SPDX-License-Identifier: AGPL-3.0-or-later

export function main(): i32 {
  let name = "ModelScript";
  println("Hello, " + name + "!");
  return 0;
}
```

Run it natively:

```bash
msc run hello.ms
msc check hello.ms   # Fast typecheck + lint without codegen
```

## 2–5 min: Values, Classes, Nullables, and Ternary

Use `struct` for inline value types (copied by value) and `class` for reference types (inheritance, interfaces, invariants). Conditionals use Python-style `a if cond else b`.

```ms
struct Point {
  x: f64;
  y: f64;
}

class Counter {
  value: i32;

  constructor(start: i32 = 0) {
    this.value = start;
  }

  inc(delta: i32 = 1): i32 {
    this.value += delta;
    return this.value;
  }
}

function labelOrDefault(label: String?): String {
  return label ?? "unnamed";
}

function maxInt(a: i32, b: i32): i32 {
  return a if a >= b else b;
}
```

## 5–8 min: Collections & Iteration

Use target-typed array and map literals with `for (x in ...)` and range loops `for (i in 0..n)`:

```ms
function summarize(): i32 {
  let scores: HashMap<String, i32> = { "alice": 100, "bob": 85 };
  let nums: Vector<i32> = [10, 20, 30];

  let total = 0;
  for (n in nums) {
    total += n;
  }
  let alice = scores.getOr("alice", 0);
  println("total=" + format(total) + " alice=" + format(alice));
  return 0;
}
```

## 8–10 min: Tagged Unions & Checked Errors

ModelScript combines exhaustive `switch` on tagged `enum` payloads with checked `throws` error propagation:

```ms
enum Shape {
  Circle(f64),
  Rect(f64, f64),
}

function area(s: Shape): f64 {
  switch (s) {
    Shape.Circle(r) => { return 3.141592653589793 * r * r; }
    Shape.Rect(w, h) => { return w * h; }
  }
}

function parsePositive(raw: String): i64 throws Error {
  let v = parseI64(raw);
  if (v <= 0) throw Error.withMessage(ErrorKind.InvalidInput, 1, "must be positive");
  return v;
}

function loadCount(raw: String): i64 {
  return parsePositive(raw) catch 1;
}
```

## 10–12 min: First-Class Tests

Write `test "..." { ... }` blocks directly in `*.test.ms` files. Normal exit passes (`0`); returning a non-zero `i32` or throwing an uncaught error fails the test.

```ms
test "point and max" {
  let p = Point { x: 1.0, y: 2.0 };
  if (p.x + p.y != 3.0) return 1;
  if (maxInt(4, 9) != 9) return 2;
}
```

Run tests with:

```bash
msc test
msc test --format=json
```

## 12–14 min: Physical Units & Static Contracts

Layer 3 lets you express physics and invariants directly in types — checked at compile time with zero runtime overhead:

```ms
function kineticEnergy(mass: f64<kg>, speed: f64<m/s>): f64<J> {
  require mass >= 0.0 kg;
  ensure result >= 0.0 J;
  return 0.5 * mass * speed * speed;
}
```

Try `msc run verified-physics/main.ms` (or `msc check --verify=infer verified-physics/main.ms` to inspect inferred/checked contracts, and `--verify=strict` for linear/integer contracts that must be statically discharged).

## 14–15 min: Multi-Target Backends

The same compiler targets WebAssembly, native ELF (`x64`/`AArch64`/`RISC-V`), C23, GPU compute (`--emit=wgsl-mir`, `--emit=spirv-mir`), and Lean 4 proofs (`--emit=lean`).

Next steps:

- Read [rosetta-stone.md](./rosetta-stone.md) to map from TypeScript, Rust, or Python.
- Read [layers.md](./layers.md) to see how Layers 1, 2, and 3 fit together.
- Run the examples in `native/examples/*/main.ms`.
