# ModelScript Native in 15 Minutes

A progressive tour of modern ModelScript (`msc`) — zero annotations, unified 6-rung auto memory, and optional formal verification and physical units.

## 0–2 min: Hello World (Zero Imports)

Hosted `main()` automatically initializes the runtime (`arenaInit(16)`), and the compiler's 6-rung auto-memory ladder chooses SROA, stack/scoped arenas, unique-owner heap + Perceus reuse, TLS acyclic RC, budgeted ORC, or (only for hosted multi-threaded cyclic apps) automatic GC — with no `--memory=...` flags or `@value`/`@managed`/`@no_gc` annotations. Common helpers like `String`, `Vector`, `HashMap`, `HashSet`, `Error`, `println`, `eprintln`, `format`, and `assertTrue` are available without imports.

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

Use `struct` for inline value types (kernel, DMA, MMIO, device drivers — copied by value) and `class` for reference types (inheritance, interfaces, invariants). Conditionals use Python-style `a if cond else b`. Deterministic cleanup uses bare-metal-safe `Closeable` / `MustClose` (lowered statically to `Type_close(&x)`, zero vtable/heap overhead) and `try ... finally` — no `using` or `with` statements needed.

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

## 14–15 min: Concurrency, Kernel Pools & Multi-Target Backends

ModelScript eliminates lock boilerplate and manual allocator modes:

- **Context-synthesized `synchronized (a, b) { ... }`:** Picks elided / MCU IRQ save+mask / SMP `spin_lock_irqsave` / kernel `SpinLock` / hosted futex `Mutex` / `AsyncMutex` (for `await`) automatically, with address-sorted multi-lock ordering and side-table locks for `@repr`/`packed`/`Mmio`.
- **Zero-annotation concurrency safety:** Alias-island unique-owner moves, Post-Init Freeze (`TS_FROZEN`), and Octagon `parFor` disjointness proofs.
- **Fallible kernel pools:** `Slab<T>`, `DmaPool<T>`, and owned `Closeable` `Arena` return `T?` / `0` on exhaustion (no `new<Allocator>` or `delete`); `kernel`/`embedded`/`@interrupt`/`realtime` reject unbounded Rung 5+ spills at compile time.
- **Multi-target backends:** WebAssembly (WasmGC), native ELF (`x64`/`AArch64`/`RISC-V`, TLAB + Immix + `.ms_stackmap` only when needed), C23, GPU compute (`@kernel`, `@workgroup_size`, `--emit=wgsl-mir`, `--emit=spirv-mir`), and Lean 4 proofs (`--emit=lean`).

## Scientific Computing, Autodiff & Interactive Tooling

ModelScript combines Julia-style numerical ergonomics with static checking, zero-allocation lowering, and integrated introspection:

- **Matrices, fused broadcasts & Einstein notation:** Write `[1.0, 2.0; 3.0, 4.0]` (use a trailing `;` for single-row/1×1 matrices like `[7.0, 8.0;]`), zero-copy transpose `A'`, linear solve `A \ b` (Cholesky/LU/QR dispatch), fused zero-alloc broadcast loops (`y .= a .* x .+ b`), and `@einsum`.
- **Zero-annotation helpers:** Omit parameter types on private and source-module `export function` declarations (e.g., `export function scaleAdd(a, b, s)`). They are monomorphized per call site with full SI unit preservation, and concrete types are required only at binary ABI boundaries (`declare`, `@external`, `@export("C")`, `export interface`, `main`, `--emit=shared`). Stamp explicit annotations anytime with `msc fmt --materialize-types` or the LSP code actions.
- **Autodiff & interval lifting:** Differentiate directly with `f'(x)` / `f''(x)` (and `x'` → `der(x)` inside `SymBlock`), or use `grad`, `valueAndGrad`, `jvp`, `vjp`, `hvp`, `jacobian`, `hessian`, `vmap`, and verified interval enclosures (`enclose`).
- **Persistent REPL & `msc inspect`:** Iterate in `msc repl` with hot-reloaded `.so` functions (`:load`, `:reload`, `:type`, `:time`, `:inspect`, `:vars`, `:reset`, `:quit`), and inspect lowering/remarks/targets with `msc inspect [--json|--fn=<name>|--mir|--x64|--wgsl|--lean]`.

See [examples/exceed-julia/main.ms](../examples/exceed-julia/main.ms) for a complete runnable showcase.

Next steps:

- Read [rosetta-stone.md](./rosetta-stone.md) to map from TypeScript, Rust, or Python.
- Read [layers.md](./layers.md) to see how Layers 1, 2, and 3 fit together.
- Run the examples in `native/examples/*/main.ms`.
