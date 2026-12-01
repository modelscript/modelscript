---
title: "Programmatic SDKs & Reference Workspaces"
description: "Overview of ModelScript's core TypeScript/AssemblyScript packages (@modelscript/sdk, editor, solve, cad, diagram, exchange) and the 13 curated workspaces in packages/examples."
---

# Programmatic SDKs & Reference Workspaces

In addition to the `msx` CLI, VS Code extension, and MCP server, ModelScript exposes modular workspace packages for embedding compilation, simulation, CAD/ECAD, diagramming, and standards exchange directly into TypeScript and AssemblyScript applications.

---

## 1. Core Programmatic Packages

| Package                 | Path                | Primary Capabilities & Subpaths                                                                                                                                                                                                                                                                 |
| :---------------------- | :------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelscript/sdk`      | `packages/sdk`      | Authoring user-defined ModelScript capabilities (`src/asc-compiler.ts`, `wasm-runner.ts`, `ts-runner.ts`), DSP primitives (`src/dsp.ts`), `@modelscript/sdk/assembly` prelude, and testing harness.                                                                                             |
| `@modelscript/editor`   | `packages/editor`   | Host-agnostic visual modeling & code editor core (`EditorLspTransport`, `createHttpLspTransport`, `EditorHostProvider`, Monaco + AntV X6 + 3D CAD + plotters).                                                                                                                                  |
| `@modelscript/solve`    | `packages/solve`    | Unified SciML-inspired dispatch (`solve`, `init`), typed problems (`ODEProblem`, `DAEProblem`, `ReachabilityProblem`), `OutwardInterval` (`@modelscript/solve/interval`), `WasmScratchPool` (`@modelscript/solve/wasm-pool`), and `VerificationCertificate` (`@modelscript/solve/certificate`). |
| `@modelscript/cad`      | `packages/cad`      | Parametric CSG (`box`, `cylinder`, `sphere`, `union`, `subtract`, `tagPatch`), OpenCascade/Manifold workers, STEP AP214/AP242 compiler, dynamic clearance, GD&T stack-up, CAD parameter inversion, Gerber/IPC-2581/IDX/Specctra ECAD, and PCB router/DRC.                                       |
| `@modelscript/diagram`  | `packages/diagram`  | `PolyglotDiagramBuilder` (`@modelscript/diagram/builder`), headless SVG icon/schematic renderer, Sugiyama/TSM/Manhattan A\* port routing, ILP port ordering, solder dots, dark-mode color inversion, and visual diffing.                                                                        |
| `@modelscript/exchange` | `packages/exchange` | FMI 2.0/3.0 export & import (`@modelscript/exchange/fmu`, FMI-LS-BUS/RMS/EMT, in-WASM PE/ELF/Mach-O CPU emulator), SSP 1.0 packaging (`@modelscript/exchange/ssp`), `CoSimMaster`, DDP/AASX/OKH, IEEE P3743, CIGRE TB 881, MDF4, and MCAP readers.                                              |

For browser Web Components (`<modelscript-viewer>`, `<modelscript-editor>`), `ModelScriptEmbed`, and `@modelscript/react` widgets, see [Embedding & Programmatic SDK](./embedding.md).

---

## 2. Curated Reference Workspaces (`packages/examples/`)

`packages/examples/` contains **13 multi-domain digital thread and RLVR workspaces** you can inspect and run locally with `msx`:

| Workspace              | Domains / Formats                                | Focus                                                                                             |
| :--------------------- | :----------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `alm-gitops`           | `modelscript.yaml`, ALM remotes                  | GitOps ALM requirement sync (`msx sync`), traceability policies (`ALM001`–`ALM004`), PR workflows |
| `asme-bpvc-viii-1`     | Modelica, SysML v2, JSON stress tables           | ASME BPVC Section VIII Div. 1 pressure vessel compliance verified via `PressureVesselOracle`      |
| `drone-chassis`        | SysML v2, Modelica, STEP, VTK                    | Multi-disciplinary CAD/FEA/CFD & manufacturing cost/carbon Pareto trade study                     |
| `drone-reachability`   | SysML v2, Modelica, OpenSCAD, CalculiX, SU2      | Cross-domain Taylor-model zonotope flowpipe reachability under gust uncertainty                   |
| `emt-screening-pack`   | PSS/E (`.raw`/`.dyr`), PSCAD (`.pscx`), SysML v2 | Multi-stage ISO interconnection and IEEE 2800 EMT screening pipeline                              |
| `pscad-microgrid`      | PSCAD, COMTRADE, Modelica, SSP                   | 230 kV IBR microgrid EMT simulation, IEEE 2800 compliance dossier, and Modelica/SSP projection    |
| `sysml-wasm-pack`      | SysML v2, Modelica, AssemblyScript/TypeScript    | Custom `@modelscript/sdk` WASM & TS capability kernels executed via `msx sysml-run`               |
| `telecom-co-microgrid` | Modelica, TypeScript tests, CTRF                 | Telecom central office DC/AC backup microgrid verification with CTRF reporting                    |
| `rlvr-acsl-migration`  | ACSL (`.csl`), Modelica (`.mo`)                  | RLVR environment: migrate legacy ACSL thermal dynamics into Modelica                              |
| `rlvr-active-filter`   | SPICE (`.cir`)                                   | RLVR environment: active filter circuit synthesis verified against SPICE transient/AC rubrics     |
| `rlvr-buck-controller` | Modelica (`.mo`)                                 | RLVR environment: closed-loop buck converter controller tuning against hidden plant testbench     |
| `rlvr-grid-redispatch` | MATPOWER (`.m`)                                  | RLVR environment: $N-1$ security-constrained generator redispatch                                 |
| `rlvr-sensor-bracket`  | OpenSCAD (`.scad`), JSON specs                   | RLVR environment: parametric sensor bracket synthesis clearing keep-out constraints               |

```bash
# Inspect and run one of the RLVR example workspaces
msx rlvr verify packages/examples/rlvr-active-filter

# Lint an example Modelica model
msx lint packages/examples/drone-reachability/modelica/DroneSimulation.mo
```
