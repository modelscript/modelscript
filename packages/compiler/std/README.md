# `@modelscript/compiler` Standard Library (`std/`)

Layered, dual-use (compile-time + runtime) ModelScript standard library.
Imports must flow **downward only** across layers (enforced by `node scripts/lint/std-layers.mjs --strict`).

## Architecture & Layers

| Layer                                      | Namespaces                                                                                                                                                              | What goes here                                                                                                                                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0 — Core**                              | `core/`                                                                                                                                                                 | Zero-dependency primitives: `Option<T>`/`Result<T>` (`result.ms`), numeric helpers (`num.ms`), byte-safe memory/cstr (`mem.ms`), core traits (`traits.ms`)                                                                            |
| **L1 — Runtime & Primitives**              | `alloc/`, `collections/`, `sync/`, `io/`                                                                                                                                | Arena/slab/ARC allocators, containers (`Vec<T>`, `HashMap`, `Span`), synchronization, streams                                                                                                                                         |
| **L2 — Data, Text & Math**                 | `text/`, `data/`, `math/`, `linalg/`, `graph/`, `rand/`, `test/`, `units/`                                                                                              | UTF-8/fonts/shaping, JSON/XML/CSV/SARIF/CTRF, elementary math, IEEE-754 outward rounding (`math/rounding.ms`), intervals (`math/interval.ms`), AD (`math/ad/`), BLAS/sparse LU, graph rewriting, PRNGs, assertions, dimensional units |
| **L3 — Numerics, DAE & ML**                | `numeric/` (incl. `ode/`), `dae/`, `tensor/`, `nn/`, `ml/`, `gpu/`, `control/`                                                                                          | ODE/DAE/SDE/DES integrators, optimization, NLP/OCP, FFT/interp/stats, DAE builder/SBG/tearing/homotopy, tensors, neural nets, ML, control                                                                                             |
| **L4 — Verification, Knowledge & Domains** | `solve/`, `verify/` (incl. `audit/`), `knowledge/`, `domain/` (`power/`, `fluids/`, `twin/`, `uq/`, `robotics/`), `interop/`, `query/`, `cad/`, `diagram/`, `exchange/` | Unified `solveDispatch`/certs, SAT/SMT/Datalog/abstract domains/reachability, OWL/SHACL/SPARQL/reasoner, domain solvers (power systems, fluids, robotics, twin, UQ), Salsa query engine, CAD/diagram/FMI                              |
| **L5 — Platform**                          | `platform/` (`gfx/`, `media/`, `present/`, `fs/`, `net/`, `os/`, `runtime/`, `sys/`)                                                                                    | RHI/WebGPU/Vulkan/shaders, audio/video, UI/compositor, filesystems, TCP/TLS/IPv6, OS/drivers/HAL/RTOS                                                                                                                                 |

## Rules

- **No upward imports:** lower layers must never import from higher layers.
- **No `stage0/` imports in new std modules:** `stage0/` is frozen for the AssemblyScript Tier-0 bootstrap.
- **Check inventory:** `node scripts/lint/std-inventory.mjs --md`
- **Check layers:** `node scripts/lint/std-layers.mjs --strict`
