# `native/` — Self-Hosted ModelScript Compiler Core

Minimal, grammar-driven replacement for `packages/compiler`.

## Layout

- `packages/` — workspace ModelScript packages:
  - `compiler/` (`@modelscript/compiler`) — self-hosted compiler & DSL:
    - `bin/msc` — launcher for the self-hosted compiler (`dist/msc.wasm`).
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
pnpm run bootstrap       # one-time asc cold start: stage0 fixed point, then msc compiles itself once
pnpm run bootstrap:seed  # daily build: committed seed (tools/seed/msc.wasm) -> gen1 -> gen2 -> gen3, installs dist/msc.wasm
pnpm run seed:verify     # seed chain and cold-start chain (asc -> stage0 -> current sources) must produce identical compilers
pnpm run seed:update     # promote a verified dist/msc.wasm to tools/seed/msc.wasm
pnpm run build           # self-host packages/compiler/src/main.ms with ./bin/msc
pnpm run regen:grammar   # regenerate packages/compiler/gen/{stage0-grammar.ms,modelscript.tblb,cst-kinds.ms}
pnpm run check <file>    # parse + elaborate + typecheck only
pnpm run test            # fast native tests (in-process)
pnpm run test:bootstrap  # bootstrap tests against stage0 only
pnpm run verify          # regen -> gen1 -> gen2 -> gen3, require gen2 == gen3, then tests
```

`verify` uses the standard three-generation fixed point (gen2 == gen3), so codegen changes converge after one extra generation instead of failing the gate.

## Struct and class semantics

- `struct` is a **value type** (default). Binding an lvalue of struct type (`let b = a`, `x = a`, a call argument, `return a.field`, a record or array element) copies it, and nested value structs are copied deeply. Fresh values (literals, call results) are not copied, and a method's receiver is always passed by reference so methods mutate the variable they are called on. `@value` forces and `@reference` disables value semantics for one `struct`.
- `class` is a **reference type** (a pointer to linear-memory storage; `@managed` opts into WasmGC). Classes support `public`/`private`/`protected` visibility, `static` methods, `constructor(...)`, RAII `destructor()` (automatically called on scope exit via `defer` with move/return elision), and `new Type(args)` / `new<Allocator> Type(args)` + `delete` / `delete<Allocator>` (supporting concrete and generic types, `Arena`, `Scratch`, `Heap`, or custom/kernel allocators; `--target=freestanding|kernel` disables plain `new` unless `DefaultAllocator.allocate` is defined).
- Implemented across `passes/value-structs.ms`, `passes/new-expr.ms`, `passes/raii.ms`, `check/`, and `emit/`: value structs have inline nested layout, contiguous `T*` arrays, a 256 KiB shadow stack (`__sp`) reclaimed on function return and per `while`/`for` loop iteration, and memberwise `==`/`!=`. Heap `class` literals route through `alloc()` when present.

## Seed policy

- `tools/seed/msc.wasm` is the committed daily seed. Compiler sources may use a language feature only once the seed supports it: the seed may lag the sources but never lead them.
- The cold start `asc -> stage0 -> current sources` is auditable from source alone; `seed:verify` requires it to reach the same fixed point as the committed seed chain, so the binary is reproducible.
- Update the seed (`seed:update`) only after `pnpm run verify` and `seed:verify` pass, and never put a feature in the sources that the previous seed cannot compile.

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
- `stage0` (`tools/bootstrap/`) supports `import { a as b }`, `import * as ns`, enum member expressions & negative variants, implicit `alloc`, `throws`/`try`/`catch`, multi-parameter generics (`<K, V>`), `interface`/`implements`, `defer`, `public`/`private`/`protected`, `static`, `constructor`/`destructor`, and `new`/`delete` with `<Allocator>`, keeping `packages/compiler/src/` 100% source-only cold-startable.
