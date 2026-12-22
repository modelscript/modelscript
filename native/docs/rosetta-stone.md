# Rosetta Stone: TypeScript / Rust / Python / ModelScript

Quick side-by-side mapping of everyday idioms. All ModelScript snippets use modern Layer 1 syntax.

| Concept                   | TypeScript                        | Rust                        | Python                      | ModelScript                                 |
| ------------------------- | --------------------------------- | --------------------------- | --------------------------- | ------------------------------------------- |
| Immutable / local binding | `let x = 10;`                     | `let x = 10;`               | `x = 10`                    | `let x = 10;`                               |
| Constant                  | `const N = 4;`                    | `const N: i32 = 4;`         | `N = 4`                     | `const N: i32 = 4;`                         |
| Safe UTF-8 string         | `"hello"` (`string`)              | `"hello"` (`&str`)          | `"hello"` (`str`)           | `"hello"` (`String`)                        |
| C string pointer (FFI)    | N/A                               | `c"hi".as_ptr()`            | `b"hi\0"`                   | `c"hi"` (`u8*`)                             |
| Print line                | `console.log("hi")`               | `println!("hi")`            | `print("hi")`               | `println("hi")`                             |
| Format scalar             | `` `${x}` ``                      | `format!("{x}")`            | `f"{x}"`                    | `format(x)`                                 |
| Ternary expression        | `cond ? a : b`                    | `if cond { a } else { b }`  | `a if cond else b`          | `a if cond else b`                          |
| Value struct              | N/A (objects on heap)             | `#[derive(Copy)] struct P`  | `@dataclass class P`        | `struct P { x: i32; }`                      |
| Reference class           | `class C { ... }`                 | `Rc<RefCell<C>>`            | `class C:`                  | `class C { ... }`                           |
| Tagged union / ADT        | `type E = { k: "A", v: number }`  | `enum E { A(f64) }`         | `A \| B` dataclass          | `enum E { A(f64) }`                         |
| Pattern match             | `switch (e.k)`                    | `match e { E::A(v) => .. }` | `match e:`                  | `switch (e) { E.A(v) => { .. } }`           |
| Nullable / Optional       | `T \| null`                       | `Option<T>`                 | `T \| None`                 | `T?`                                        |
| Null coalescing           | `x ?? d`                          | `x.unwrap_or(d)`            | `x if x is not None else d` | `x ?? d`                                    |
| Non-null assert           | `x!`                              | `x.unwrap()`                | `assert x is not None`      | `x!`                                        |
| Dynamic array literal     | `const v: number[] = [1, 2]`      | `let v = vec![1, 2];`       | `v = [1, 2]`                | `let v: Vector<i32> = [1, 2];`              |
| Hash map literal          | `new Map([["a", 1]])`             | `HashMap::from([("a", 1)])` | `{"a": 1}`                  | `let m: HashMap<String, i32> = { "a": 1 };` |
| For-each loop             | `for (const x of xs)`             | `for x in xs`               | `for x in xs:`              | `for (x in xs) { ... }`                     |
| Range loop                | `for (let i = 0; i < n; i++)`     | `for i in 0..n`             | `for i in range(n):`        | `for (i in 0..n) { ... }`                   |
| Throwing function         | `function f(): T` (untyped throw) | `fn f() -> Result<T, E>`    | `def f() -> T:` (untyped)   | `function f(): T throws Error`              |
| Catch with fallback       | `try { f() } catch { d }`         | `f().unwrap_or(d)`          | `try: f()\nexcept: d`       | `f() catch d`                               |
| Inline test block         | `test("ok", () => { ... })`       | `#[test] fn ok() { ... }`   | `def test_ok(): ...`        | `test "ok" { ... }`                         |
| Raw / unsafe pointer      | N/A                               | `unsafe { *p }`             | `ctypes`                    | `unsafe { p[0] }`                           |
| Physical units            | Runtime wrapper                   | External crate (`uom`)      | Runtime (`pint`)            | `let d: f64<m> = 10.0 m;`                   |
| Pre / post contracts      | Runtime assert                    | `debug_assert!`             | `assert`                    | `require cond; ensure cond;`                |
| GPU compute kernel        | WebGPU WGSL string                | External crate              | CUDA / Triton               | `@kernel @workgroup_size(64, 1, 1)`         |

## Key Gotchas When Coming from Other Languages

- **From TypeScript:** Use `a if cond else b` instead of `cond ? a : b`. Errors are explicitly declared with `throws`.
- **From Rust:** No borrow checker needed for everyday code — arenas handle lifetimes automatically; use `new<Heap>` or `Rc` only when objects must outlive a scope.
- **From Python:** Semicolons terminate statements, braces delimit blocks, and types are statically checked at compile time with zero GC pauses.
- **From `native/packages/compiler/src/`:** The compiler itself follows bootstrap Stage-0 restrictions (no generics, `"..." as u8*`). Always write normal Layer 1 code in user projects.
