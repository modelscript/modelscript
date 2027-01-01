# ModelScript's Three Progressive Layers

ModelScript is designed so you only pay for the complexity you actually need. Most programs stay in Layer 1; you opt into Layer 2 for low-level control and Layer 3 for mathematical rigor and engineering domains.

```
+-------------------------------------------------------------------+
| Layer 3: Engineering, Formal Verification & DSLs                  |
|   f64<m/s> units  |  require / ensure  |  SoA DAE  |  Lean 4      |
+-------------------------------------------------------------------+
| Layer 2: Systems & Performance                                    |
|   unsafe ptrs  |  Slab / DmaPool / Arena  |  synchronized  |  @kernel |
+-------------------------------------------------------------------+
| Layer 1: Everyday Core (Default)                                  |
|   6-rung auto memory  |  Closeable  |  String  |  struct/class    |
+-------------------------------------------------------------------+
```

## Layer 1 — Everyday Core

Write idiomatic, safe, zero-annotation application code with minimal ceremony:

- **6-Rung Unified Auto-Memory Ladder:** No manual `--memory=auto|rc|gc|static` modes or ownership annotations (`@value`, `@reference`, `@managed`, `@unmanaged`, `@no_gc`). The compiler automatically picks the cheapest sound tier: (1) SROA / registers, (2) stack & scoped fn/loop/task arenas, (3) unique-owner heap + deterministic last-use free + Perceus in-place reuse (0 RC header), (4) TLS acyclic non-atomic RC (`CYCLIC = 0`, borrow-call RC elision), (5) budgeted ORC (growable per-thread purple buffers), and (6) automatic GC (WasmGC on `web`; TLAB nursery + Immix + `.ms_stackmap` on `native` only for hosted multi-threaded cyclic/contended apps with no realtime/ISR paths).
- **Bare-metal-safe cleanup & auto-ZSTs:** `Closeable` (`close(): void`) and `MustClose extends Closeable` are automatically move-only and pinned in place, lowering statically to inline `Type_close(&x)` across normal, early-return, and `throw` paths with zero vtable/heap overhead, paired with `try ... finally` (no `using`/`with`). Empty and recursively empty non-`@repr("C")` structs are auto-ZSTs.
- **Zero-annotation generics, `const` eval & reflection:** Variadic type packs (`<...Ts>`) with expansion (`...args`) and `(...Cs) => R` function types; concrete generic specialization (`struct Matrix<f32, 4, 4>` overriding `Matrix<T, const R: usize, const C: usize>`); purity-based compile-time `const` initializer evaluation (inferred automatically without `comptime`/`constexpr` keywords); compile-time struct reflection via unrolled `for (f in fieldsOf<T>())` (`f.name`, `f.get(obj)`, `f.set(ptr, val)`).
- **Zero-import prelude:** `String`, `Vector`, `HashMap`, `HashSet`, `Display`, `Error`, `println`, `eprintln`, `printLine`, `printErrorView`, `format`, and `assertTrue`.
- **Modern syntax:** Safe `"..."` `String` literals, target-typed `[...]` and `{ "k": v }` literals, `for (x in ...)` / `0..n`, comprehensions, `a if cond else b`, `T?` nullables, `??` / `!`, exhaustive tagged `enum` `switch`. `struct` is an inline value type (kernel/DMA/MMIO/drivers); `class` is a reference type.
- **Coroutines & concurrency safety:** Tail-position `return await expr;` lowers to symmetric tail-transfer. Alias-island unique-owner moves, Post-Init Freeze (`TS_FROZEN`), Octagon `parFor` disjointness proofs, and context-synthesized `synchronized (target1, ...) { ... }` keep concurrency safe without annotations.
- **Checked errors & testing:** `throws Error`, `try`/`catch`/`finally`, inline `expr catch fallback`, and first-class `test "name" { ... }` blocks.
- **Rich stdlib:** Short barrels under `@modelscript/std/{coll,core,data,fmt,fs,http,io,json,regex,text,time}`.

Typical use cases: CLI tools, JSON/HTTP services, data transforms, scripts, and general libraries.

## Layer 2 — Systems & Performance

Opt in per function or block when targeting tight latency budgets, hardware interfaces, or accelerators:

- **Fallible typed kernel pools:** `Slab<T>` (including `Slab.emplace`/`emplacePtr`), `DmaPool<T>`, and owned `Closeable` `Arena` return `T?` / `0` on exhaustion with pool provenance tracking (no `new<Allocator>` or `delete`). `kernel`, `embedded`, `@interrupt`, and `realtime` targets reject unbounded Rung 5+ spills at compile time.
- **Pool-backed async executors:** `Executor.spawnIn(allocator, ...)` allocates coroutine frames in typed pools (`SlabAllocator`/arenas) with zero hidden heap allocation.
- **Context-synthesized `synchronized (target1, ...) { ... }`:** Selects one of 6 modes per block — elided, MCU IRQ save+mask, SMP `spin_lock_irqsave`, kernel `SpinLock`, hosted futex `Mutex`, or `AsyncMutex` (when the body contains `await`) — with address-sorted multi-lock acquisition and side-table locks for `@repr`/`packed`/`Mmio`.
- **Open-world plugin ABI & C++ interop:** `export interface` emits a stable 2-word `ms_dyn_fatptr_t` ABI with exported `__ms_ovtab_*` vtables (`close` at slot 0); compile plugins with `--emit=shared` (`c23-shared`) and load them with `DynamicLib` (`@modelscript/std/sys/dynlib`). Scoped C++ header imports (`import { ... } from cpp:"./header.hpp"`) use `node tools/cpp-bridge/bridge.mjs --header <header>`.
- **Explicit `unsafe`:** Raw pointers (`T*`), C strings (`c"..."`), FFI bindings (`@external`), and manual pointer arithmetic are isolated inside `unsafe { ... }` blocks.
- **SoA, fusion & SIMD:** Structure-of-Arrays layouts (`@modelscript/std/coll`), automatic MIR elementwise producer-consumer loop fusion (`mir-fusion.ms`), and explicit SIMD widths (`--simd-width=128|256`).
- **GPU compute:** Mark kernels with `@kernel` and `@workgroup_size(x, y, z)` and emit WGSL or SPIR-V (`--emit=wgsl-mir`, `--emit=spirv-mir`).
- **Bare-metal & cross-targets:** Emit native `elf-x64`, `x64-obj`, `aarch64`, `riscv`, `thumb`, `pe64`, `c23`, or `wasm` with zero runtime dependencies (`@noRuntimeInit`, `@interrupt`, `@repr`).

Typical use cases: kernels, embedded firmware, compilers, parsers, numerical inner loops, and GPU shaders.

## Layer 3 — Engineering, Formal Verification & DSLs

Encode physical laws, invariants, and domain models directly in the type system and compiler pipeline:

- **Compile-time SI dimensional analysis:** `f64<m>`, `f64<s>`, `f64<m/s>`, `f64<kg>`, `f64<N>`, `f64<J>` prevent unit bugs with zero runtime cost.
- **In-body contracts & prover:** `require`, `ensure`, class invariants, loop invariants, and `decreases` clauses verified statically via interval, LRA, octagon, zonotope, and EUF/array solvers (`--verify=infer|strict|runtime|off`).
- **Lean 4 proof export:** Generate machine-checkable proof obligations with `--emit=lean` and proof lock manifests (`--emit-proof-lock`).
- **Native SoA DAE engine (`@modelscript/std/dae`):** Acausal `ConnectGraph`, symbolic differentiation, Pantelides index reduction, Tarjan BLT, Cellier tearing, FMU 2.0/3.0 export, and adjoint sensitivities.
- **Scientific & engineering packs:** `@modelscript/std/{cad,diagram,domain,knowledge,ml,nn,solve,tensor,units}`.

Typical use cases: safety-critical controllers, Modelica/DAE simulation, robotics, power systems, CAD/diagram pipelines, and formally verified libraries.
