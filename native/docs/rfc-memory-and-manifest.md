# RFC: `package.mson` Manifest & Unified 6-Rung Auto-Memory Runtime

- **Status:** Adopted (Unified Zero-Annotation Design — Wave C)
- **Scope:** `native/packages/compiler`, `native/packages/std`, `native/packages/query`
- **Motivation:** Enable writing everything from bare-metal kernels/MCUs to large, long-running, multi-threaded full-stack platforms (such as Bayt al-Mal, ~1.6M LOC) in ModelScript Native (`.ms` / `.msx`) with **zero allocator syntax and zero manual `--memory=` mode selection**.

---

## Summary

ModelScript Native replaces manual `--memory=auto|rc|gc|static` mode selection and ownership annotations (`@value`, `@reference`, `@managed`, `@unmanaged`, `@no_gc`) with a single **6-Rung Unified Auto-Memory Ladder**:

| Rung  | Strategy                                                                 | Cost / Scope                                                                                                                                           |
| :---- | :----------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** | SROA / registers                                                         | 0 allocations; inline `struct` value types and scalarized fields                                                                                       |
| **2** | Stack & scoped fn/loop/task arenas                                       | O(1) bump + rewind (`Arena` also remains an owned `Closeable` domain object)                                                                           |
| **3** | Unique-owner heap + deterministic last-use free + Perceus in-place reuse | 0 RC header; deterministic teardown on last use or reassignment                                                                                        |
| **4** | TLS acyclic non-atomic RC (`CYCLIC = 0`)                                 | Non-atomic refcount with borrow-call RC elision                                                                                                        |
| **5** | Budgeted ORC                                                             | Growable per-thread purple buffers + bounded incremental cycle sweeps                                                                                  |
| **6** | Automatic GC                                                             | WasmGC on `web`; TLAB nursery + Immix + `.ms_stackmap` on `native` **only** for hosted multi-threaded cyclic/contended apps with no realtime/ISR paths |

**Target guardrails:** `kernel`, `embedded`, `@interrupt`, and `realtime` targets reject unbounded Rung 5+ spills at compile time.

### Core Design Principles

1. **Zero-annotation everyday code:** No `@value`/`@reference`/`@managed`/`@unmanaged`/`@no_gc`, no `using`/`with`, no `new<Allocator>` or `delete`, and no manual `--memory=auto|rc|gc|static` flags. `struct` remains an inline value type (kernel/DMA/MMIO/device drivers); `class` is a reference type. Hardware/ABI attributes (`@external`, `@repr`, `@interrupt`, `@kernel`, `@workgroup_size`) and Pythonic expressions (`a if cond else b`, `0..n`, comprehensions) remain first-class.
2. **Bare-metal-safe cleanup:** `Closeable` (`close(): void`) and `MustClose extends Closeable` lower statically to inline `Type_close(&x)` with zero vtable/heap overhead, paired with `try ... finally`.
3. **Fallible typed kernel pools:** `Slab<T>`, `DmaPool<T>`, and owned `Arena` return `T?` / `0` on exhaustion with pool provenance tracking.
4. **Context-synthesized synchronization:** `synchronized (target1, ...) { ... }` selects among 6 modes automatically — elided, MCU IRQ save+mask, SMP `spin_lock_irqsave`, kernel `SpinLock`, hosted futex `Mutex`, or `AsyncMutex` (for `await`) — with address-sorted multi-lock acquisition and side-table locks for `@repr`/`packed`/`Mmio`.
5. **Zero-annotation concurrency safety:** Alias-island unique-owner moves, Post-Init Freeze (`TS_FROZEN`), and Octagon `parFor` disjointness proofs.

```text
User code (.ms / .msx)   -->   100% annotation-free (struct = value, class = ref)
package.mson / .json     -->   target: "native" | "wasm" | "web" | "embedded" | "kernel" | "realtime"
alloc-analysis.ms        -->   Places values automatically across Rungs 1–4
Rung 5 / 6 fallback      -->   Budgeted ORC (hosted) | WasmGC / Immix+stackmap (hosted MT cyclic only)
kernel/embedded/ISR/RT   -->   Rejects unbounded Rung 5+ spills at compile time
```

---

## Part 1 — `package.mson` / `package.json` Workspace Manifest

### Resolution Order

Extend `packages/compiler/src/module/package.ms` (currently resolving `package.json` and `.modelscript/lock.json`):

1. Look for `package.mson` in the package directory first.
2. Fall back to `package.json` if absent, reading the `"modelscript": { ... }` object (with fallback to top-level standard keys such as `name`, `version`, `workspaces`, and `exports`).
3. Keep `.modelscript/lock.json` as the resolved lockfile for reproducible builds.

### `.mson` Syntax

`.mson` is a strict superset of JSON parsed in Stage-0-compatible `module/package.ms`:

- Line comments (`// ...`) and block comments (`/* ... */`)
- Trailing commas in objects and arrays
- Unquoted identifier keys (e.g., `nativeDeps`, `leanCerts`)

Strict JSON files remain valid `.mson` documents without modification.

### Standard Schema

```jsonc
// package.mson
{
  "name": "@baytalmal/host-server",
  "version": "0.1.0",
  "workspaces": ["apps/*", "packages/*", "services/*"],
  "exports": {
    ".": "./src/main.ms",
    "./ui": "./src/app.msx",
  },
  "target": "native", // "native" | "wasm" | "web" | "embedded" | "kernel" | "realtime"
  // No manual "memory" mode required — the 6-rung auto-memory ladder derives placement from `target` & call graph.
  "nativeDeps": {
    "sqlite3": { "header": "sqlite3.h", "link": "static" },
    "libpq": { "header": "libpq-fe.h", "link": "dynamic" },
  },
  "verify": {
    "contracts": true,
    "leanCerts": ["src/accounting/ledger.ms"],
  },
}
```

### Field Semantics & CLI Precedence

| Field             | Values / Shape                                                        | Purpose                                                             |
| :---------------- | :-------------------------------------------------------------------- | :------------------------------------------------------------------ |
| `name`, `version` | `String`                                                              | Package identity for workspace resolution and lockfiles             |
| `workspaces`      | `String[]`                                                            | Monorepo glob roots resolved incrementally                          |
| `exports`         | `Record<String, String>`                                              | Subpath exports supporting both `.ms` and `.msx` modules            |
| `target`          | `"native" \| "wasm" \| "web" \| "embedded" \| "kernel" \| "realtime"` | Target profile driving auto-memory ladder & `synchronized` lowering |
| `nativeDeps`      | `Record<String, { header, link }>`                                    | C header & `"static" \| "dynamic"` link specification               |
| `verify`          | `{ contracts: bool, leanCerts: String[] }`                            | Contract checking & Lean 4 proof-certificate targets                |

**Precedence:** Explicit CLI flags (such as `--target=...`) in `packages/compiler/src/main.ms` always override manifest defaults. Manual `--memory=auto|rc|gc|static` modes are retired in favor of automatic rung selection.

---

## Part 2 — Shared Compiler & Runtime Foundation

All 6 rungs sit behind the whole-program escape/alias placement engine in `packages/compiler/src/passes/alloc-analysis.ms`, which automatically selects per allocation site:

- **Rung 1 — SROA / registers** (scalarized fields and inline `struct` values)
- **Rung 2 — Stack & scoped fn/loop/task arenas** (`__stackAlloc`, `scratchAlloc`, thread-local `Region`; `Arena` remains an owned `Closeable` domain object)
- **Rung 3 — Unique-owner heap + deterministic last-use free + Perceus in-place reuse** (0 RC header)
- **Rung 4 — TLS acyclic non-atomic RC** (`CYCLIC = 0`, borrow-call RC elision)
- **Rung 5 — Budgeted ORC** (growable per-thread purple buffers + bounded incremental cycle sweeps)
- **Rung 6 — Automatic GC** (WasmGC on `web`; TLAB nursery + Immix + `.ms_stackmap` on `native` only for hosted multi-threaded cyclic/contended apps with no realtime/ISR paths)

`kernel`, `embedded`, `@interrupt`, and `realtime` targets reject unbounded Rung 5+ spills at compile time.

Two shared upgrades benefit every mode:

### 2.1 Thread-Local & Task-Local `Region` (`packages/std/src/mem/region.ms`)

Today, `region.ms` (line 28) stores a single global `let gRegionPool: usize = 0;`. Under concurrent multi-threaded execution (`sync/pool`), overlapping `regionEnter()` / `regionExit()` calls from different threads would corrupt each other's saved mark records.

- **Per-thread pool table:** Mirror `arena.ms`'s `ARENA_THREAD_TABLE_ADDR` pattern so each OS/worker thread owns an independent `RegionPool` chain.
- **Invisible HTTP request scoping:** Wrap request dispatch inside `packages/std/src/http/server.ms` in a `regionEnter()` / `defer regionExit()` boundary so route handlers reclaim transient request allocations in O(1) with zero user annotations.
- **Task-attached regions for `async`/`await`:** Allow an async `Future`/task frame to carry its own `RegionPool*` across suspension points, resetting automatically when the task finishes.

### 2.2 Incremental, Unbounded `alloc-analysis.ms`

Current fixed limits in `packages/compiler/src/passes/alloc-analysis.ms` (lines 112–114):

- `MAX_LOCALS_PER_FN = 512`
- `MAX_SITES_PER_FN = 256`
- `MAX_FN_COUNT = 4096`

For a 2,600+ file, ~1.6M LOC monorepo:

- **Dynamic sizing:** Replace fixed-size tables with growable linear-memory arrays (`growI32` / `growUsize` pattern).
- **Per-module escape summaries:** Serialize `{ paramEscapes, retAliasesParam, retAllocatesFresh }` into `.msc-cache` / `@modelscript/query` (Salsa) so edits re-analyze only invalidated packages rather than the entire closed-world program.

---

## Part 3 — Rung 4 & Rung 5: TLS Acyclic RC & Budgeted ORC Runtime

Used automatically for shared non-cyclic graphs (Rung 4, `CYCLIC = 0`, non-atomic refcount with borrow-call RC elision) and cyclic graphs (Rung 5, budgeted ORC). Zero stop-the-world pauses, deterministic teardown, and trivial C FFI.

### 3.1 Automatic Selection (Supersedes `--memory=rc`)

There is no manual `--memory=rc` preset. When escape analysis determines an allocation is shared:

- Acyclic single-thread graphs select **Rung 4** (non-atomic TLS RC, borrow-call elision).
- Cyclic graphs on hosted targets select **Rung 5** (ORC with Perceus in-place reuse via `payloadCap` and budgeted incremental cycle reclamation so users never need `Weak<T>`).
- `kernel`, `embedded`, `@interrupt`, and `realtime` targets reject unbounded Rung 5+ spills at compile time and direct callers to fallible `Slab<T>`, `DmaPool<T>`, or owned `Arena`.

### 3.2 Hardening `packages/std/src/mem/rc.ms`

Existing layout (24-byte header preceding payload pointer):

```text
[offset -24: strongCount (i32)]
[offset -20: weakCount   (i32)]
[offset -16: flags       (i32)]  // bit 0: RAW_DTOR, bit 1: HAS_DTOR, bits 2..3: color, bit 4: BUFFERED, bit 5: CYCLIC
[offset -12: payloadCap  (i32)]  // for Perceus in-place reuse
[offset  -8: dtorFn      (usize)]
```

Required upgrades for production multi-threaded server/UI workloads:

1. **Unbounded purple-root buffers:** Replace the fixed `MAX_CYCLE_NODES = 256` cap with dynamically growable per-thread purple-root buffers plus a global overflow list so large ERP/UI object graphs never drop cycle candidates.
2. **Incremental / budgeted cycle sweeps:** Trigger Bacon-Rajan trial-deletion sweeps in bounded work budgets tied to allocation thresholds instead of unbounded synchronous pauses.
3. **Thread-safe atomic refcounts:** Audit all `strongCount` / `weakCount` / color-bit transitions under `sync/pool` contention (acquire/release ordering on decrement-to-zero before destructor execution; lock-free fast path for non-cyclic acyclic types).

---

## Part 4 — Rung 6: Automatic GC (Hosted Multi-Threaded Cyclic/Contended Only)

Selected automatically (no `--memory=gc` flag) **only** for hosted multi-threaded cyclic/contended graphs with no realtime/ISR paths:

- **WASM / Web targets:** Uses native **WasmGC** (`MIR_TY_GCREF`).
- **Native targets (`c23-mir`, `x64-mir`, `aarch64-mir`, `riscv-mir`):** Uses a **Precise Generational GC** (TLAB nursery + Immix old gen + `.ms_stackmap` root maps on native backends, portable shadow stack on C23).

### 4.1 Shared MIR Lowering Pass (`packages/compiler/src/passes/mir-opt/gc-lower.ms`)

Runs after MIR optimization passes and before target emitters when targeting native `--memory=gc`. Uses the existing `MIR_TY_GCREF` type tag in `packages/compiler/src/ir/mir.ms` (line 22) to cleanly separate traced heap references from raw `MIR_TY_PTR` and inline value `MIR_TY_STRUCT`.

Responsibilities:

1. **Static type descriptors (`.rodata`):**
   - For every `class`, closure environment, and `Vector<GCRef>` (or GC-ref array), emit a `GcTypeDesc` record containing object byte size, pointer-field bitmap, array element kind (`isGcRefArray`), and optional finalizer hook.
   - Index descriptors via a 16-bit `typeId` in an 8-byte GC object header (alongside age/mark/forwarding bits).
2. **Generational write barriers:**
   - On every store of a `MIR_TY_GCREF` into a heap object field or array slot (`obj.field = val`), emit an inline card-marking barrier:
     ```c
     gcCardTable[(uintptr_t)obj >> 9] = 1; // 1 byte per 512 B card (~2 instructions)
     ```
   - Skip barriers when storing non-`GCRef` scalars, storing `null`, or storing into freshly allocated nursery objects known not to be promoted (optimization pass).
3. **Safepoint polls:**
   - Insert lightweight thread-local polls (`if (unlikely(tl->gcEpoch != globalEpoch)) gcSafepointSlow();`) at function prologues (or before return), loop backedges, and TLAB allocation slow-paths.
4. **C FFI state transitions & root pinning:**
   - Around `@external` C calls (`sqlite3`, `libpq`, `openssl`), emit automatic thread state transitions (`GC_IN_MANAGED` → `GC_IN_NATIVE` → `GC_IN_MANAGED`) so blocking I/O or database calls never stall stop-the-world coordination.
   - Pin any `MIR_TY_GCREF` arguments via explicit `GcHandle` slots when required, and disallow passing unpinned moving pointers into C.

### 4.2 Precise Root Discovery (Two-Stage Backend Rollout)

#### Stage 1 — Portable C23 Shadow Stack (`emit/c23-mir.ms`)

Lower every `MIR_TY_GCREF` local live across a safepoint into a Henderson-style shadow-stack frame:

```c
struct GcFrame {
  struct GcFrame* prev;
  uint32_t count;
  void* roots[N];
};
```

Push on function entry, unlink on every exit path, and keep `roots[]` synchronized across safepoints. 100% standard C23 with zero compiler extensions—immediately validates the entire GC runtime and multi-threaded semantics.

#### Stage 2 — Zero-Overhead Native Stack Maps (`emit/x64-mir.ms`, `aarch64-mir.ms`, `riscv-mir.ms`)

Eliminate shadow-stack push/pop overhead in direct native machine-code backends by emitting a compact `.ms_stackmap` section in ELF64 (`emit/elf64.ms`) and PE64 (`emit/pe64.ms`):

- Keyed by safepoint return-address PC (binary-searched or hashed during collection).
- Stores `{ frameSize, stackSlotBitmap, calleeSavedRegMask }`.
- Zero runtime instructions on the normal execution path; the GC unwinds frames and updates live root slots directly in place during minor/major pauses.

### 4.3 Pure-ModelScript GC Runtime (`packages/std/src/mem/gc/`)

| Module          | Responsibility                                                                                   |
| :-------------- | :----------------------------------------------------------------------------------------------- |
| `index.ms`      | Public runtime entrypoints, init/config, stats, heap dump hooks                                  |
| `tlab.ms`       | Per-thread allocation buffer (64–256 KB); 3-instruction bump-pointer fast path                   |
| `nursery.ms`    | Young generation Cheney semi-space copying collector; promotes after 2 survivals                 |
| `immix.ms`      | Old generation Immix mark-region allocator (32 KB blocks, 128 B lines, opportunistic evacuation) |
| `card-table.ms` | 512 B card table scanning for old→young remembered sets                                          |
| `safepoint.ms`  | Global epoch coordination, thread park/resume, `GC_IN_NATIVE` state handling                     |
| `handle.ms`     | Persistent and scoped `GcHandle` table for C FFI and global roots                                |

**Resource cleanup policy:** Deterministic cleanup uses bare-metal-safe `Closeable` (`close(): void`) and `MustClose extends Closeable` (static inline `Type_close(&x)` lowering, zero vtable/heap overhead) plus `try ... finally` (no `using`/`with`). GC finalizers are strictly an optional fallback safety net, not the primary resource lifecycle mechanism.

---

## Part 5 — Context-Synthesized `synchronized` & Fallible Kernel Pools

- **`synchronized (target1, ...) { ... }`** (`packages/compiler/src/passes/synchronized.ms`) synthesizes one of 6 locking protocols per statement: (0) elided, (1) MCU IRQ save+mask, (2) SMP `spin_lock_irqsave`, (3) kernel `SpinLock`, (4) hosted futex `Mutex`, or (5) `AsyncMutex` (when the body contains `await`). Multiple targets are deduplicated and acquired in ascending address order to prevent AB/BA deadlock; `@repr`, `@packed`, and `Mmio` targets use side-table lock words to preserve exact hardware layout.
- **Fallible typed kernel pools** (`Slab<T>`, `DmaPool<T>`, owned `Arena` in `packages/std/src/mem/`) return `T?` / `0` when exhausted or closed, track pool provenance (`MS_ERR_POOL_MISMATCH`, `MS_ERR_DANGLING_ARENA`, `MS_ERR_POOL_LEAK` in `verify/memory-safety.ms`), and require no `new<Allocator>` or `delete` syntax.
- **Zero-annotation concurrency safety:** Alias-island unique-owner moves, Post-Init Freeze (`TS_FROZEN`), and Octagon `parFor` disjointness proofs eliminate manual `Send`/`Sync`/lifetime annotations.

---

## Part 6 — Phased Implementation Plan

| Milestone                                                  | Scope & Target Files                                                                                                                                                                                                                                                 | Deliverables                                                                                                                                                                                                                                          | Verification Gates                                                                                                          |
| :--------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------- |
| **M1 — `package.mson` & Memory Profile Plumbing**          | `packages/compiler/src/module/package.ms`<br>`packages/compiler/src/passes/alloc-config.ms`<br>`packages/compiler/src/main.ms`<br>`packages/compiler/src/cli/help.ms`                                                                                                | Parse `package.mson` (comments, trailing commas, unquoted keys) with fallback to `package.json`; expose `target`, `memory`, `exports` (`.ms`/`.msx`), `nativeDeps`, `verify`; wire `MEMORY_MODE_RC` & `--memory=rc`; enforce CLI override precedence. | `make verify`<br>`make test-cli-dx`<br>Unit tests for `.mson`/`.json` parsing & override precedence                         |
| **M2 — Thread-Local `Region` & Scalable `alloc-analysis`** | `packages/std/src/mem/region.ms`<br>`packages/std/src/http/server.ms`<br>`packages/compiler/src/passes/alloc-analysis.ms`<br>`packages/query/`                                                                                                                       | Replace global `gRegionPool` with per-thread table; wrap HTTP requests in `regionEnter`/`regionExit`; lift `MAX_FN_COUNT`, `MAX_SITES_PER_FN`, `MAX_LOCALS_PER_FN` fixed caps; cache per-module escape summaries in `.msc-cache` / Salsa.             | `make verify`<br>`make test-posix`<br>Multi-threaded `Region` isolation test & >5k-function synthetic stress test           |
| **M3 — Production ORC (`--memory=rc`)**                    | `packages/std/src/mem/rc.ms`<br>`packages/compiler/src/passes/alloc-analysis.ms`<br>`packages/compiler/src/passes/raii.ms`                                                                                                                                           | Enable `ALLOC_FALLBACK_RC` + `regionInfer` + `rcReuse` + `rcCycleCollect` under `--memory=rc`; replace `MAX_CYCLE_NODES = 256` with growable per-thread purple buffers; add budgeted incremental cycle sweeps; audit multi-threaded atomics.          | `make verify`<br>`make test-c23`<br>`make test-multi-target`<br>Multi-threaded cycle-graph stress test (>100k cyclic nodes) |
| **M4 — Shared MIR GC Lowering + C23 Shadow-Stack GC**      | `packages/compiler/src/passes/mir-opt/gc-lower.ms`<br>`packages/std/src/mem/gc/{index,tlab,nursery,immix,card-table,safepoint,handle}.ms`<br>`packages/compiler/src/emit/c23-mir.ms`<br>`packages/compiler/src/emit/c23-runtime.ms`                                  | Emit `GcTypeDesc` `.rodata` tables, card-marking write barriers, safepoint polls, and `GC_IN_NATIVE` + `GcHandle` C FFI wrappers; C23 Henderson shadow-stack frames; TLAB Cheney nursery + Immix old gen runtime.                                     | `make verify`<br>`make test-gc`<br>`make test-c23`<br>`make test-c23-release`<br>`make bench-native`                        |
| **M5 — Native `.ms_stackmap` Emission**                    | `packages/compiler/src/emit/x64-mir.ms`<br>`packages/compiler/src/emit/x64-regalloc.ms`<br>`packages/compiler/src/emit/elf64.ms`<br>`packages/compiler/src/emit/pe64.ms`<br>`packages/compiler/src/emit/aarch64-mir.ms`<br>`packages/compiler/src/emit/riscv-mir.ms` | Track live `MIR_TY_GCREF` slots/regs at safepoints during regalloc; emit `.ms_stackmap` sections in ELF64/PE64; hook runtime stack unwinder to update roots in place without shadow-stack overhead.                                                   | `make verify-x64-selfhost`<br>`make test-x64`<br>`make test-multi-target`<br>`make bench-x64-vs-c23`                        |
| **M6 — Full-Stack Server & Monorepo Stress Verification**  | New soak tests under `native/testsuite/` & `native/tools/host/`                                                                                                                                                                                                      | Long-running multi-threaded HTTP + SQLite FFI soak test run identically under `--memory=rc` and `--memory=gc`; assert bounded RSS, `< 1 ms` p99 minor GC pause, zero leaks, and deterministic `@resource` cleanup.                                    | `make test-all`<br>`make test-posix`<br>Soak harness RSS & latency report                                                   |

---

## Pitfalls & Stage-0 Bootstrap Constraints

1. **Stage-0 compiler compatibility:** All files reachable from `packages/compiler/src/` must remain `stage0`-compilable (no generics, no modern `String` literals where `u8*` is expected by `msc0`, and follow the compiler-internal conventions listed in `native/llms.txt`). Every milestone touching compiler sources must keep `make verify`'s three-generation fixed-point check (`gen2 == gen3`) green.
2. **Low-memory linear-memory lock slot coordination:** Preserve the existing fixed control-slot map below POSIX `SCRATCH_PATH` (address `576`):
   - `512..527` — `packages/std/src/mem/arena.ms`
   - `528..543` — `packages/std/src/mem/heap.ms`
   - `544..547` — `packages/std/src/mem/region.ms`
   - `548..551` — `packages/std/src/mem/rc.ms`
   - `552..575` — **Reserved for `packages/std/src/mem/gc/`** (safepoint/TLAB/card-table global locks and roots)
3. **C FFI pointer movement safety:** Under a moving nursery/evacuating GC, never pass raw unpinned `MIR_TY_GCREF` pointers to C functions that might hold them across safepoints or re-enter ModelScript. Always pass pinned `GcHandle` slots or copy/extract raw byte buffers (`u8*`) inside `GC_IN_NATIVE` regions.
4. **No unverified `MIR_TY_GCREF` ↔ `MIR_TY_PTR` casts:** Enforce strict checks in `gc-lower.ms` / `ir/mir-verify.ms` so raw pointer arithmetic cannot forge or hide traced references from the collector.
