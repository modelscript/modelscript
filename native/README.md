# `native/` — Self-Hosted ModelScript Compiler Core

Minimal, grammar-driven replacement for `packages/compiler`.

## Layout

- `packages/` — workspace ModelScript packages:
  - `compiler/` (`@modelscript/compiler`) — self-hosted compiler & DSL:
    - `bin/msc` — native-first POSIX launcher (prefers up-to-date `dist/msc_native`, falls back to `dist/msc.wasm` via Node; set `MSC_USE_WASM=1` to force WASM).
    - `src/` — pipeline-aligned kebab-case modules: `main.ms`, `diag.ms`, `parse/`, `syntax/`, `module/`, `ir/`, `elaborate/`, `passes/`, `check/`, `emit/`, and `grammar/` ([modelscript.ms](packages/compiler/src/grammar/modelscript.ms), `regen.ms`).
    - `gen/` — generated grammar artifacts (`stage0-grammar.ms`, `modelscript.tblb`, `cst-kinds.ms`; do not edit by hand).
  - `std/` (`@modelscript/std`) — short namespaces (`core`, `mem`, `str`, `coll`, `io`, `fs`, `fmt`, `sys`, `net`, `sync`, `test`) with full-word types/functions (`InputStream`, `OutputStream`, `StringView`, `Vector<T>`, `throws Error`, `readAllToView`). See `packages/std/README.md`.
- `testsuite/` — polyglot language conformance tests (`modelscript/{syntax,operators,control-flow,functions,types,pointers,generics,diagnostics}/`; `known-gaps/*.todo.ms` are not run).
- `tools/` — bootstrap & host tooling:
  - `bootstrap/` — minimal `stage0` bootstrap compiler (`asc` → `bootstrap.wasm`), `prep.mjs`, and `tests/`.
  - `host/` — `run-wasm.mjs` (WASI Preview 1 + bootstrap host runtime) and `test-runner.mjs` (fast in-process runner).

## Commands

```bash
cd native
make build               # self-host packages/compiler/src/main.ms with ./packages/compiler/bin/msc
make build-native        # build and verify native dist/msc_native (used automatically by bin/msc)
make regen-grammar       # regenerate packages/compiler/gen/{stage0-grammar.ms,modelscript.tblb,cst-kinds.ms}
make test                # parallel WASM test suite (pass JOBS=N to override concurrency)
make test-gc             # parallel --memory=gc test suite
make test-c23            # parallel C23 backend test suite
make test-mir-backends   # parallel WASM-MIR vs C23-MIR parity suite
make test-all            # run all test suites (including certs, GPU, phase6/7, POSIX E2E, LSP)
make verify              # regen -> gen1 -> gen2 -> gen3, require gen2 == gen3, then parallel tests
make verify-native       # C23 self-hosting fixed-point verification
# Source-only cold start (only command requiring `asc` via pnpm/node):
pnpm run bootstrap       # asc -> stage0 fixed point -> msc0 -> dist/msc.wasm
```

`verify` uses the standard three-generation fixed point (gen2 == gen3), so codegen changes converge after one extra generation instead of failing the gate.

## Struct and class semantics

- `struct` is a **value type** (default). Binding an lvalue of struct type (`let b = a`, `x = a`, a call argument, `return a.field`, a record or array element) copies it, and nested value structs are copied deeply. Fresh values (literals, call results) are not copied, and a method's receiver is always passed by reference so methods mutate the variable they are called on. `@value` forces and `@reference` disables value semantics for one `struct`.
- `class` is a **reference type** (a pointer to linear-memory storage; `@managed` opts into WasmGC). Classes support `public`/`private`/`protected` visibility, `static` methods, `constructor(...)`, RAII `destructor()` (automatically called on scope exit via `defer` with move/return elision), and `new Type(args)` / `new<Allocator> Type(args)` + `delete` / `delete<Allocator>` (supporting concrete and generic types, `Arena`, `Scratch`, `Heap`, or custom/kernel allocators; `--target=freestanding|kernel` disables plain `new` unless `DefaultAllocator.allocate` is defined).
- Implemented across `passes/value-structs.ms`, `passes/new-expr.ms`, `passes/raii.ms`, `check/`, and `emit/`: value structs have inline nested layout, contiguous `T*` arrays, a 256 KiB shadow stack (`__sp`) reclaimed on function return and per `while`/`for` loop iteration, and memberwise `==`/`!=`. Heap `class` literals route through `alloc()` when present.

## Bootstrap policy

- Bootstrapping is 100% source-only (`asc -> stage0 -> msc0 -> dist/msc.wasm`); no prebuilt `.wasm` seed binary is committed to Git.
- Compiler sources in `packages/compiler/src/` stay `stage0`-compilable, upgrading `tools/bootstrap/` as needed when adopting new language features in the compiler itself.

## Test conventions

- `*.test.ms` exporting `test_*(): i32` (0 = pass) or `main()`.
- `// expect-error[: substring]` asserts compilation fails (optionally with that diagnostic).

## Pipeline

`module/loader (parse/ + syntax/) -> elaborate/ -> passes/{monomorph, new-expr, throws, interfaces, value-structs, raii, defer, dce} -> check/ -> emit/`

- `passes/monomorph.ms`: specializes generic functions and types (multi-param calls, syntactic + expected-type inference, generic `new Type<T>(...)`).
- `passes/new-expr.ms`: lowers `new` / `new<Allocator>` and `delete` / `delete<Allocator>` (with target-aware default allocator policy).
- `passes/throws.ms`, `passes/raii.ms`, & `passes/defer.ms`: lowers `throws`/`throw`/`try`/`catch` to zero-unwinding `__ErrRet__<T>__<E>` value structs, synthesizes RAII `destructor()` guards with move/return elision, and runs `defer` / `errdefer` LIFO on scope exit.
- `passes/interfaces.ms`: closed-world tag dispatch (`T__dyn`) with heap boxing for value-struct implementors.
- `passes/dce.ms`: whole-program reachability DCE from entry exports, `main`, `_start`, and globals.
- Compiler-generated allocations (`new Type(...)`, closures, `class` literals) share the arena `alloc`; `@modelscript/std/mem/arena` is loaded implicitly when needed.

## Language notes

- `enum` variants are nominal (`Kind.A` has type `Kind` and is not implicitly interchangeable with raw `i32` or other enums).
- **Checked postfix `!`:** `x!` unwraps a nullable `T?` (including scalar optionals `__Opt__*`), traps via `__trap()` on `null`, rejects non-nullable types at compile time, and narrows `x` (and simple member paths like `a.b!`) to non-null for the remainder of the enclosing block. Prefer `?? default`, `?.`, or explicit narrowing where possible.
- **Immutability:** `const` locals/globals and `readonly` fields (assignable only in constructors or initializers) are enforced by the type checker.
- **Ergonomics:** `do { ... } while (cond);`, `<<=` / `>>=`, short-circuiting `&&=` / `||=` / `??=`, optional chaining `?.prop` / `?.[i]` / `?.(args)`, shorthand records `{ x, y }`, untyped destructuring `let { x, y } = p;`, named parameters in function types `(a: i32, b: i32) => i32`, interface property getters (`get x(): T;`), default argument filling on constructors/methods/functions (including zero-arg `Vector`, `HashMap`, `HashSet`, `Deque`), and an implicit prelude for `String`, `Vector`, `HashMap`, `Display`, and `Error` (loaded on demand when not locally declared).
- **Strictness warnings:** pass `--warn-strict` (e.g. `msc check file.ms --warn-strict`) to warn on non-`bool` conditions and implicit narrowing / `usize`-mixing integer conversions.
- **Class `==`:** reference identity unless `equals` or `Eq` is implemented; value structs use memberwise `==`/`!=`, and `String`/`StringView` compare contents.
- `stage0` (`tools/bootstrap/`) supports `import { a as b }`, `import * as ns`, enum member expressions & negative variants, implicit `alloc`, `throws`/`try`/`catch`, multi-parameter generics (`<K, V>`), `interface`/`implements`, `defer`, `public`/`private`/`protected`, `static`, `constructor`/`destructor`, and `new`/`delete` with `<Allocator>`, keeping `packages/compiler/src/` 100% source-only cold-startable.
