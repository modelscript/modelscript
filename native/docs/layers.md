# ModelScript's Three Progressive Layers

ModelScript is designed so you only pay for the complexity you actually need. Most programs stay in Layer 1; you opt into Layer 2 for low-level control and Layer 3 for mathematical rigor and engineering domains.

```
+-------------------------------------------------------------------+
| Layer 3: Engineering, Formal Verification & DSLs                  |
|   f64<m/s> units  |  require / ensure  |  SoA DAE  |  Lean 4      |
+-------------------------------------------------------------------+
| Layer 2: Systems & Performance                                    |
|   unsafe ptrs  |  Heap / Allocator / Rc  |  SIMD  |  @kernel GPU  |
+-------------------------------------------------------------------+
| Layer 1: Everyday Core (Default)                                  |
|   auto arena  |  String  |  Vector/HashMap  |  struct/class/enum  |
+-------------------------------------------------------------------+
```

## Layer 1 — Everyday Core

Write idiomatic, safe, zero-GC application code with minimal ceremony:

- **Automatic arena initialization:** Hosted `main()` and `test` entries invoke `arenaInit(16)` automatically.
- **Zero-import prelude:** `String`, `Vector`, `HashMap`, `HashSet`, `Display`, `Error`, `println`, `eprintln`, `printLine`, `printErrorView`, `format`, and `assertTrue`.
- **Modern syntax:** Safe `"..."` `String` literals, target-typed `[...]` and `{ "k": v }` literals, `for (x in ...)` / `0..n`, `a if cond else b`, `T?` nullables, `??` / `!`, exhaustive tagged `enum` `switch`.
- **Checked errors & testing:** `throws Error`, `try`/`catch`, inline `expr catch fallback`, and first-class `test "name" { ... }` blocks.
- **Rich stdlib:** Short barrels under `@modelscript/std/{coll,core,data,fmt,fs,http,io,json,regex,text,time}`.

Typical use cases: CLI tools, JSON/HTTP services, data transforms, scripts, and general libraries.

## Layer 2 — Systems & Performance

Opt in per function or block when targeting tight latency budgets, hardware interfaces, or accelerators:

- **Explicit memory control:** Choose arena, stack, `Heap`, `Rc`, or custom `Allocator` strategies (`--memory=auto|gc|static`, `--explain-alloc`, `--alloc-stats`).
- **Explicit `unsafe`:** Raw pointers (`T*`), C strings (`c"..."`), FFI bindings, and manual pointer arithmetic are isolated inside `unsafe { ... }` blocks.
- **SoA & SIMD:** Structure-of-Arrays layouts (`@modelscript/std/coll`) and explicit SIMD widths (`--simd-width=128|256`).
- **GPU compute:** Mark kernels with `@kernel` and `@workgroup_size(x, y, z)` and emit WGSL or SPIR-V (`--emit=wgsl-mir`, `--emit=spirv-mir`).
- **Bare-metal & cross-targets:** Emit native `elf-x64`, `x64-obj`, `aarch64`, `riscv`, `thumb`, `pe64`, `c23`, or `wasm` with zero runtime dependencies (`@noRuntimeInit`).

Typical use cases: kernels, embedded firmware, compilers, parsers, numerical inner loops, and GPU shaders.

## Layer 3 — Engineering, Formal Verification & DSLs

Encode physical laws, invariants, and domain models directly in the type system and compiler pipeline:

- **Compile-time SI dimensional analysis:** `f64<m>`, `f64<s>`, `f64<m/s>`, `f64<kg>`, `f64<N>`, `f64<J>` prevent unit bugs with zero runtime cost.
- **In-body contracts & prover:** `require`, `ensure`, class invariants, loop invariants, and `decreases` clauses verified statically via interval, LRA, octagon, zonotope, and EUF/array solvers (`--verify=infer|strict|runtime|off`).
- **Lean 4 proof export:** Generate machine-checkable proof obligations with `--emit=lean` and proof lock manifests (`--emit-proof-lock`).
- **Native SoA DAE engine (`@modelscript/std/dae`):** Acausal `ConnectGraph`, symbolic differentiation, Pantelides index reduction, Tarjan BLT, Cellier tearing, FMU 2.0/3.0 export, and adjoint sensitivities.
- **Scientific & engineering packs:** `@modelscript/std/{cad,diagram,domain,knowledge,ml,nn,solve,tensor,units}`.

Typical use cases: safety-critical controllers, Modelica/DAE simulation, robotics, power systems, CAD/diagram pipelines, and formally verified libraries.
