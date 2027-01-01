# Rosetta Stone: TypeScript / Rust / Python / ModelScript

Quick side-by-side mapping of everyday idioms. All ModelScript snippets use modern Layer 1 syntax.

| Concept                    | TypeScript                         | Rust                        | Python                      | ModelScript                                              |
| -------------------------- | ---------------------------------- | --------------------------- | --------------------------- | -------------------------------------------------------- |
| Immutable / local binding  | `let x = 10;`                      | `let x = 10;`               | `x = 10`                    | `let x = 10;`                                            |
| Constant                   | `const N = 4;`                     | `const N: i32 = 4;`         | `N = 4`                     | `const N: i32 = 4;`                                      |
| Safe UTF-8 string          | `"hello"` (`string`)               | `"hello"` (`&str`)          | `"hello"` (`str`)           | `"hello"` (`String`)                                     |
| C string pointer (FFI)     | N/A                                | `c"hi".as_ptr()`            | `b"hi\0"`                   | `c"hi"` (`u8*`)                                          |
| Print line                 | `console.log("hi")`                | `println!("hi")`            | `print("hi")`               | `println("hi")`                                          |
| Format scalar              | `` `${x}` ``                       | `format!("{x}")`            | `f"{x}"`                    | `format(x)`                                              |
| Ternary expression         | `cond ? a : b`                     | `if cond { a } else { b }`  | `a if cond else b`          | `a if cond else b`                                       |
| Value struct               | N/A (objects on heap)              | `#[derive(Copy)] struct P`  | `@dataclass class P`        | `struct P { x: i32; }`                                   |
| Reference class            | `class C { ... }`                  | `Rc<RefCell<C>>`            | `class C:`                  | `class C { ... }`                                        |
| Resource cleanup           | `using x = ...` (`Symbol.dispose`) | `Drop` trait                | `with ... as x:`            | `implements Closeable` / `MustClose` + `try ... finally` |
| Critical section / lock    | N/A (single-threaded)              | `Mutex::lock()`             | `with lock:`                | `synchronized (a, b) { ... }`                            |
| Fallible kernel pool       | N/A                                | `slab::Slab<T>`             | N/A                         | `Slab<T>` (`emplace`/`emplacePtr`) / `DmaPool<T>`        |
| Variadic type pack         | `<T extends any[]>(...a: T)`       | Macros / tuples             | `*args: *Ts`                | `function f<...Ts>(...args: Ts)`                         |
| Generic specialization     | N/A                                | Specialize via traits       | `@singledispatch`           | `struct Matrix<f32, 4, 4> { ... }`                       |
| Compile-time `const` eval  | N/A                                | `const fn`                  | N/A                         | `const X = pureFn(4);` (auto-inferred)                   |
| Struct reflection          | `Object.keys(obj)` (runtime)       | Proc-macro derive           | `dataclasses.fields(obj)`   | `for (f in fieldsOf<T>()) { f.name, f.get(o) }`          |
| Async tail-transfer / pool | `return await p;` (heap frame)     | Boxed future recursion      | `return await f()`          | `return await f();` / `Executor.spawnIn(...)`            |
| Shared plugin ABI / load   | Dynamic `import()`                 | `abi_stable` + `libloading` | `ctypes.CDLL`               | `export interface` + `--emit=shared` + `DynamicLib`      |
| C++ header interop         | Node-API / Emscripten              | `cxx` / `bindgen`           | `pybind11`                  | `import { ... } from cpp:"./h.hpp"` (`bridge.mjs`)       |
| Tagged union / ADT         | `type E = { k: "A", v: number }`   | `enum E { A(f64) }`         | `A \| B` dataclass          | `enum E { A(f64) }`                                      |
| Pattern match              | `switch (e.k)`                     | `match e { E::A(v) => .. }` | `match e:`                  | `switch (e) { E.A(v) => { .. } }`                        |
| Nullable / Optional        | `T \| null`                        | `Option<T>`                 | `T \| None`                 | `T?`                                                     |
| Null coalescing            | `x ?? d`                           | `x.unwrap_or(d)`            | `x if x is not None else d` | `x ?? d`                                                 |
| Non-null assert            | `x!`                               | `x.unwrap()`                | `assert x is not None`      | `x!`                                                     |
| Dynamic array literal      | `const v: number[] = [1, 2]`       | `let v = vec![1, 2];`       | `v = [1, 2]`                | `let v: Vector<i32> = [1, 2];`                           |
| Hash map literal           | `new Map([["a", 1]])`              | `HashMap::from([("a", 1)])` | `{"a": 1}`                  | `let m: HashMap<String, i32> = { "a": 1 };`              |
| For-each loop              | `for (const x of xs)`              | `for x in xs`               | `for x in xs:`              | `for (x in xs) { ... }`                                  |
| Range loop                 | `for (let i = 0; i < n; i++)`      | `for i in 0..n`             | `for i in range(n):`        | `for (i in 0..n) { ... }`                                |
| Throwing function          | `function f(): T` (untyped throw)  | `fn f() -> Result<T, E>`    | `def f() -> T:` (untyped)   | `function f(): T throws Error`                           |
| Catch with fallback        | `try { f() } catch { d }`          | `f().unwrap_or(d)`          | `try: f()\nexcept: d`       | `f() catch d`                                            |
| Inline test block          | `test("ok", () => { ... })`        | `#[test] fn ok() { ... }`   | `def test_ok(): ...`        | `test "ok" { ... }`                                      |
| Raw / unsafe pointer       | N/A                                | `unsafe { *p }`             | `ctypes`                    | `unsafe { p[0] }`                                        |
| Physical units             | Runtime wrapper                    | External crate (`uom`)      | Runtime (`pint`)            | `let d: f64<m> = 10.0 m;`                                |
| Pre / post contracts       | Runtime assert                     | `debug_assert!`             | `assert`                    | `require cond; ensure cond;`                             |
| GPU compute kernel         | WebGPU WGSL string                 | External crate              | CUDA / Triton               | `@kernel @workgroup_size(64, 1, 1)`                      |
| Matrix literal & transpose | Nested arrays                      | `ndarray` / `nalgebra`      | `np.array(...)`, `A.T`      | `[1.0, 2.0; 3.0, 4.0]`, `A'`                             |
| Linear solve               | Library call                       | Crate call                  | `np.linalg.solve(A, b)`     | `A \ b`                                                  |
| Fused broadcast            | `.map(...)` chain                  | Iterator loop               | `y[:] = a * x + b`          | `y .= a .* x .+ b`                                       |
| Unannotated generic helper | Generic `<T>` required             | Generic `<T>` required      | `def f(a, b):` (untyped)    | `function f(a, b)` (monomorphized)                       |
| Autodiff / derivatives     | External lib                       | External crate              | JAX / PyTorch               | `f'(x)` / `valueAndGrad` / `jvp` / `vjp`                 |
| Introspection & REPL       | `node` REPL / flags                | `cargo asm` / `evcxr`       | `ipython` / `dis`           | `msc inspect` / `msc repl` (`:reload`)                   |

## Key Gotchas When Coming from Other Languages

- **From TypeScript:** Use `a if cond else b` instead of `cond ? a : b`. Errors are explicitly declared with `throws`. Use `Closeable`/`MustClose` + `try ... finally` instead of `using`.
- **From Rust:** No borrow checker or lifetime annotations needed — the 6-rung unified auto-memory ladder handles SROA, stack/scoped arenas, unique-owner heap + Perceus reuse, TLS acyclic non-atomic RC, budgeted ORC, and (only for hosted multi-threaded cyclic/contended apps) automatic GC. `MustClose` structs are auto-move-only and auto-pinned; empty structs are auto-ZSTs; MIR automatically fuses elementwise producer-consumer loops. Use `Slab<T>` (`emplace`/`emplacePtr`), `DmaPool<T>`, or `Arena` for fallible kernel pools (no `new<Allocator>` or `delete`).
- **From Python:** Semicolons terminate statements, braces delimit blocks, and types are statically checked. Keep Pythonic `a if cond else b`, `0..n`, and comprehensions.
- **From Julia:** Matrix literals use commas and semicolons (`[1.0, 2.0; 3.0, 4.0]`), and single-row or 1×1 matrices require a trailing `;` (e.g., `[7.0, 8.0;]`, `[9.0;]`). Postfix `'` triggers transpose/derivative immediately after an identifier, `)`, `]`, `}`, or `'`; char literals like `'a'` remain supported. Parameter types may be omitted on private and source-module `export function` declarations, while binary ABI boundaries (`declare`, `@external`, `@export("C")`, `export interface`, `main`, `--emit=shared`) require concrete types. Use `msc fmt --materialize-types` to stamp inferred annotations into source.
- **From `native/packages/compiler/src/`:** The compiler itself follows bootstrap Stage-0 restrictions (no generics, `"..." as u8*`). Always write normal Layer 1 code in user projects.
