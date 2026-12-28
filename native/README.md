# `native/` — Self-Hosted ModelScript Compiler Core

Minimal, grammar-driven replacement for `packages/compiler`.

## Layout

- `packages/` — workspace ModelScript packages (5 packages):
  - `compiler/` (`@modelscript/compiler`) — self-hosted compiler, DSL, verification stack, multi-target backends, and IDE/agent servers:
    - `bin/msc` — native-first POSIX launcher (prefers up-to-date `dist/msc_native`, falls back to `dist/msc.wasm` via Node; set `MSC_USE_WASM=1` to force WASM).
    - `src/` — pipeline-aligned kebab-case modules: `main.ms`, `diag.ms`, `diag-explain.ms`, `test-runner.ms`, `parse/`, `syntax/`, `module/`, `ir/`, `elaborate/`, `passes/` (including `passes/mir-opt/`), `check/`, `verify/`, `emit/`, `cli/`, `grammar/` ([modelscript.ms](packages/compiler/src/grammar/modelscript.ms), `mir.ms`, `regen.ms`, `regen-mir.ms`), plus `lsp/`, `dap/`, `mcp/`, and `workbench/`.
    - `gen/` — generated grammar artifacts (`modelscript.tblb`, `modelscript-tblb.ms`, `cst-kinds.ms`, `mir.tblb`, `mir-tblb.ms`, `mir-cst-kinds.ms`, `stage0-grammar.ms`; do not edit by hand).
  - `std/` (`@modelscript/std`) — core/systems standard library with short C-style namespaces (`cli`, `coll`, `compress`, `core`, `crypto`, `data`, `encoding`, `fmt`, `fs`, `gpu`, `graph`, `http`, `i18n`, `io`, `json`, `log`, `math`, `mem`, `net`, `query` facade, `regex`, `sym`, `sync`, `sys`, `test`, `text`, `time`, `units`) and full-word types/functions (`InputStream`, `OutputStream`, `String`, `Vector<T>`, `throws Error`, `readAllToView`). Scientific/domain subpaths remain exported for backward compatibility. See [packages/std/README.md](packages/std/README.md).
  - `sci/` (`@modelscript/sci`) — scientific, simulation, ML/NN, CAD/diagram, knowledge, and engineering domain namespaces re-exported over `@modelscript/std`: `domain` (`domain/power`, `domain/fluids`, `domain/robotics`, `domain/twin`, `domain/humanities`), `cad`, `diagram`, `knowledge`, `ml`, `nn`, `tensor`, `dae`, `exchange`, `interop`, `solve`. See [packages/sci/README.md](packages/sci/README.md).
  - `query/` (`@modelscript/query`) — GC-free linear-memory Salsa-2022 incremental query engine and multi-domain `WorkspaceIndex` (`src/{index,query,shared-query,lint-runner,workspace-index}.ms`).
  - `languages/` — flagship native engineering language frontends and registry (`index.ms`): `modelica/` (`.mo`), `sysml2/` (`.sysml`/`.kerml`), `pscad/` (`.pscx`), and `psse/` (`.raw`/`.dyr`).
- `testsuite/` — language conformance tests (`modelscript/{baremetal,bench,contracts,control-flow,diagnostics,functions,generics,gpu,memory,operators,overloads,pointers,security,simd,syntax,types}/`).
- `tools/` — bootstrap & host tooling:
  - `bootstrap/` — minimal `stage0` bootstrap compiler (`asc` → `bootstrap.wasm`), `prep.mjs`, and `tests/`.
  - `host/` — `run-wasm.mjs` (WASI Preview 1 + bootstrap host runtime), `test-runner.mjs` (fast in-process runner), multi-target/GPU/LSP/DAP/MCP/CLI test runners, and benchmark harnesses.

## Commands

### `Makefile` targets

```bash
cd native
make build               # self-host packages/compiler/src/main.ms -> dist/msc.wasm
make build-native        # build and verify native dist/msc_native (used automatically by bin/msc)
make build-split         # split-compilation build via tools/host/msc-build.mjs
make build-grammar       # compile packages/compiler/src/grammar/modelscript.ms -> dist/ms_grammar.wasm
make build-stage0        # compile tools/bootstrap/main.ms -> dist/bootstrap.wasm
make regen-grammar       # regenerate packages/compiler/gen/* (modelscript & mir tables + stage0 grammar)
make verify              # regen-grammar -> gen1 -> gen2 -> gen3, require gen2 == gen3, then parallel tests
make verify-native       # C23 self-hosting fixed-point verification
make verify-x64-selfhost # x86-64 self-hosting verification
make test                # parallel WASM test suite (pass JOBS=N to override concurrency)
make test-native         # self-hosted native C23 test runner (zero Node, JOBS=N)
make test-bootstrap      # stage-0 bootstrap tests
make test-gc             # parallel --memory=gc test suite (JOBS=N)
make test-c23            # parallel C23 backend test suite (JOBS=N)
make test-c23-release    # parallel C23 release suite (JOBS=N)
make test-mir            # parallel --verify-mir-roundtrip (JOBS=N)
make test-mir-opt        # parallel --verify-mir-opt (JOBS=N)
make test-mir-backends   # parallel WASM-MIR vs C23-MIR parity suite (JOBS=N)
make test-certs          # proof certs & Lean 4 replay
make test-gpu            # WGSL & SPIR-V GPU backend tests
make test-phase6         # Phase 6 AD/reach/UQ/opt parity
make test-phase7         # Phase 7 relational & sync parity
make test-track1         # MIR flag parity tests
make test-posix          # native POSIX + TCP/HTTP loopback E2E
make test-lsp            # native JSON-RPC LSP integration tests
make test-dap            # native JSON-RPC DAP integration tests
make test-mcp            # native JSON-RPC MCP integration tests
make test-cli-dx         # CLI DX E2E checks
make test-outline-api    # CLI outline/API JSON checks
make test-msc-test-json  # `msc test` JSON output checks
make test-lint-fix       # lint auto-fix & rule filter E2E tests
make test-x64            # direct x86-64 ELF64 backend tests (JOBS=N)
make test-multi-target   # multi-target codegen & emulation tests
make test-fuzz           # soundness fuzzer
make test-all            # run full test suite (all suites listed in Makefile test-all)
make bench-native        # WASM-MIR vs C23-MIR benchmark parity
make bench-x64-vs-c23    # x86-64 vs C23 benchmark parity
make bench-patho         # 7-kernel pathological x64/WASM/C23 benchmark
make bench-incr          # incremental cache timing & bit-for-bit parity check
make opt-wasm ARGS="..." # run wasm-opt-pass.mjs on a compiled wasm artifact
make clean-tmp           # remove temporary scratch dirs under dist/
# Source-only cold start (only command requiring `asc` via pnpm/node):
pnpm run bootstrap       # asc -> stage0 fixed point -> msc0 -> dist/msc.wasm
```

`verify` uses the standard three-generation fixed point (`gen2 == gen3`), so codegen changes converge after one extra generation instead of failing the gate.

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

```
parse/ + syntax/ (module/loader.ms)
  -> elaborate/
  -> passes/ (monomorph, overloads, unions, new-expr, throws, interfaces,
              virtual-dispatch, value-structs, raii, resources, defer,
              alloc-analysis, contracts, effects, thread-safety, macros,
              inline, opt, scalar-opt, dce, lint/lint-fix, audit-safety, verify-*)
  -> check/ (checkProgramPreOpt / checkProgram)
  -> passes/hir-to-mir.ms
  -> verify/ + ir/mir-verify.ms
  -> passes/mir-opt/ (mem2reg, sroa, sccp, gvn, dce, inline, licm, scev,
                      dependence, ifconv, vectorize, idiom, egraph,
                      abstract-interp, ad, interval-lift, stochastic-lift,
                      symbolic, rel, sync, uniformity, security, mir-verify-opt)
  -> emit/ (multi-target backends: wasm-mir, c23-mir, x64-mir/elf64/pe64,
            aarch64-mir, riscv-mir, thumb-mir, wgsl-mir, spirv-mir,
            amdgpu-mir, intel-xe-mir, lean, symbolic)
```

Tooling and IDE/agent integrations built on the compiler live in `lsp/`, `dap/`, `mcp/`, `cli/`, and `workbench/`.

- `passes/monomorph.ms`: specializes generic functions and types (multi-param calls, syntactic + expected-type inference, generic `new Type<T>(...)`).
- `passes/new-expr.ms`: lowers `new` / `new<Allocator>` and `delete` / `delete<Allocator>` (with target-aware default allocator policy).
- `passes/throws.ms`, `passes/raii.ms`, & `passes/defer.ms`: lowers `throws`/`throw`/`try`/`catch` to zero-unwinding `__ErrRet__<T>__<E>` value structs, synthesizes RAII `destructor()` guards with move/return elision, and runs `defer` / `errdefer` LIFO on scope exit.
- `passes/interfaces.ms`: closed-world tag dispatch (`T__dyn`) with heap boxing for value-struct implementors.
- `passes/dce.ms`: whole-program reachability DCE from entry exports, `main`, `_start`, and globals.
- `verify/`: formal verification and abstract interpretation passes (SAT/DPLL-T, EUF, LRA/exact-LRA, NLSAT, octagon/interval/zonotope/alias/AI domains, Craig interpolation, CHC/Spacer, barrier certificates/flowpipes, polyhedral reachability, STL, GR(1) synthesis, CEGIS, proof certificates & caching).
- Compiler-generated allocations (`new Type(...)`, closures, `class` literals) share the arena `alloc`; `@modelscript/std/mem/arena` is loaded implicitly when needed.

## Language notes

- `enum` variants are nominal (`Kind.A` has type `Kind` and is not implicitly interchangeable with raw `i32` or other enums).
- **Checked postfix `!`:** `x!` unwraps a nullable `T?` (including scalar optionals `__Opt__*`), traps via `__trap()` on `null`, rejects non-nullable types at compile time, and narrows `x` (and simple member paths like `a.b!`) to non-null for the remainder of the enclosing block. Prefer `?? default`, `?.`, or explicit narrowing where possible.
- **Immutability:** `const` locals/globals and `readonly` fields (assignable only in constructors or initializers) are enforced by the type checker.
- **Ergonomics:** `do { ... } while (cond);`, `<<=` / `>>=`, short-circuiting `&&=` / `||=` / `??=`, optional chaining `?.prop` / `?.[i]` / `?.(args)`, shorthand records `{ x, y }`, untyped destructuring `let { x, y } = p;`, named parameters in function types `(a: i32, b: i32) => i32`, interface property getters (`get x(): T;`), default argument filling on constructors/methods/functions (including zero-arg `Vector`, `HashMap`, `HashSet`, `Deque`), and an implicit prelude for `String`, `Vector`, `HashMap`, `Display`, and `Error` (loaded on demand when not locally declared).
- **Strictness warnings:** pass `--warn-strict` (e.g. `msc check file.ms --warn-strict`) to warn on non-`bool` conditions and implicit narrowing / `usize`-mixing integer conversions.
- **Class `==`:** reference identity unless `equals` or `Eq` is implemented; value structs use memberwise `==`/`!=`, and `String`/`StringView` compare contents.
- `stage0` (`tools/bootstrap/`) supports `import { a as b }`, `import * as ns`, enum member expressions & negative variants, implicit `alloc`, `throws`/`try`/`catch`, multi-parameter generics (`<K, V>`), `interface`/`implements`, `defer`, `public`/`private`/`protected`, `static`, `constructor`/`destructor`, and `new`/`delete` with `<Allocator>`, keeping `packages/compiler/src/` 100% source-only cold-startable.
