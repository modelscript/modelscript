## 0.1.0 (2026-12-02)

### 🚀 Features

- **compiler:** native WebAssembly GLR parser compiler (`buildParser`), arena-native compilation pipeline (`DAEBuilder`), Salsa incremental `QueryEngine`, Triple Graph Grammars (TGG), Critical Pair Analysis (CPA), E-graph equality saturation, and 19 Nelson-Oppen formal verification theory oracles (`@modelscript/dsl`, `@modelscript/runtime`)
- **languages:** polyglot engineering compiler supporting 174 domain languages (19 Alpha, 155 Pre-Alpha) including Modelica 3.x, SysML v2, STEP (ISO 10303), KiCad/ECAD, OWL2 (`SROIQ(D)` tableau reasoner), PSCAD, PSS/E, OpenDSS, GENSYS, SIMPACK, OLGA, SPICE, SBML, SWMM, OpenDRIVE, OpenSCENARIO, ReqIF, SSP, and native ModelScript (`.msx`)
- **ai & rlvr:** verifiable RLVR environment suites, anti-hack verifiers, and WebGPU Small Language Model (`@modelscript/webgpu-slm`, `@modelscript/rlvr-core`)
- **security & ops:** hardened non-root containers, read-only zero-egress `sim-runner` simulation sidecar, Caddy edge probe blocking, semantic tokens, and automated backup/rollback deployment sentinel
- **simulate:** numerical DAE/ODE simulation engine with SUNDIALS CVODE/IDA, variable-order BDF, DOPRI5, WASM Pantelides index reduction, Kron tearing, interval arithmetic, McCormick relaxations, homotopy continuation, WebGPU batched solvers, surrogate ROMs, and Monte Carlo analysis (`@modelscript/simulate`)
- **exchange:** FMI 2.0 and FMI 3.0 FMU export/import (Model Exchange, Co-Simulation, Scheduled Execution), directional derivatives, terminals and icons XML, SSP 1.0 container toolkit, and distributed MQTT/WASM co-simulation orchestrator (`@modelscript/exchange`)
- **cad:** Constructive Solid Geometry (CSG), OpenCascade/Manifold B-Rep kernel, STEP AP242 tessellation and assembly extraction, web-native ECAD PCB layout, netlist extraction, and Gerber DRC (`@modelscript/cad`, `@modelscript/diagram`)
- **tooling:** polyglot Language Server Protocol (`@modelscript/lsp`), Model Context Protocol server with formal verification tools (`@modelscript/mcp`), unified `msx` CLI (`@modelscript/cli`), VS Code Web IDE (`@modelscript/ide`), and Tauri v2 desktop application (`@modelscript/desktop`)
- **platform:** ModelScript federated engineering platform (`@modelscript/api`, `@modelscript/web`, `@modelscript/react`, `@modelscript/embed`) with ActivityPub federation, Personal Activity Git Vault (Git Smart HTTP), SED-ML/SSP/DAKOTA simulation studies, and polyglot package registry
- **ee:** Enterprise Edition (`@modelscript/ee`) with offline Ed25519 license verification, NERC CIP / FERC CEII / FDA 21 CFR Part 11 compliance, SSO/SAML, RBAC, Slurm HPC dispatch, and Digital Twin historian

### 🩹 Fixes

- **ci:** add Smart Hybrid version resolution, idempotent registry publishing, and `minimatch` v11 compatibility shim for Nx release workflows
- **compiler:** enforce strict real/integer coercion rules, nested record field constant folding, and balanced DAE verification across Modelica and polyglot flatteners
- **web:** include synthesized fallback files for non-activity repositories and harden SSR component typing

### 🔥 Performance

- **compiler:** linear-memory Struct-of-Arrays (SoA) DAE lowering, WASM annotation evaluation kernel, pre-baked MSL 4.1.0 icon hydration, and $O(1)$ symbol table lookups
- **ci:** dynamic RAM/CPU-aware test factorization (`test-coordinator.js`), 8-shard parallel test matrix, and pre-built multi-target Docker Bake caching
