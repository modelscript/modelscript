---
title: "Why We Ditched Tree-sitter and Passive PLM Databases: WASM GLR, Merkle Trees, TGGs & Nelson-Oppen"
slug: compiled-digital-thread-glr-merkle-tgg-nelson-oppen
date: 2026-12-06
author: omar
tags: [architecture, glr, merkle-trees, tgg, nelson-oppen, digital-thread, wasm]
featured: false
draft: true
description: "Inside ModelScript's compiler frontend and live digital thread: custom WASM GLR parsing, 64-bit Merkle CSTs, Triple Graph Grammars, and Nelson-Oppen oracles."
ogAlt: "ModelScript Architecture — WASM GLR, Merkle Trees, TGGs, and Nelson-Oppen Digital Thread"
social:
  twitter: >-
    Why we replaced Tree-sitter and passive PLM trace tables with a shared WASM GLR linear-memory CST, 64-bit Merkle trees, Triple Graph Grammars, and Nelson-Oppen cross-domain verification across hundreds of engineering formats.
  linkedin: |
    Most digital-thread tools fail because engineering models sit behind opaque vendor files synced by fragile one-shot glue scripts.

    In Part 2 of our launch series, we walk through how ModelScript compiles hundreds of engineering formats inside one shared WebAssembly index:
    • Why we built a declarative WASM GLR parser (`@modelscript/dsl`) instead of Tree-sitter (0.16–0.19 ms incremental re-parse at N = 5,000, zero FFI copies)
    • 64-bit bottom-up Merkle CST digests (`strings_merkle.ts`) for O(log N) dirty subtree invalidation
    • Bidirectional Triple Graph Grammar (`tggRule`) hyperedges + Nelson-Oppen theory combination demonstrated live on our Surgical Robot Harmonic Drive (SysML v2 ↔ URDF ↔ Modelica ↔ STEP AP242) and Syria 400 kV Grid
  hashtags: [Compilers, WebAssembly, DigitalThread, FormalVerification, SysMLv2, ModelScript]
---

In [Part 1](/blog/2026-12-04-introducing-modelscript), we showed how ModelScript turns engineering models into fast, deterministic rewards for Physical AI across hundreds of formats.

None of that works if the compiler treats each file as an isolated blob—or spends milliseconds copying AST nodes back and forth across a JS/C FFI bridge on every keystroke. Here is how the frontend and cross-language digital thread actually work under the hood.

---

## 1. Custom WASM GLR parsing & `@modelscript/dsl` (Why not Tree-sitter)

Early prototypes hit two structural walls with Tree-sitter:

1. **Engineering grammars are genuinely ambiguous.** Modelica (`name` vs. `type_specifier` vs. matrix slicing), Fortran fixed-form columns, SysML v2 contextual keywords, and SPICE deck continuations require unbounded lookahead or Generalized LR (GLR) fork/merge. Tree-sitter forces those conflicts into hundreds of lines of hand-maintained C `scanner.c` code per language—untenable across hundreds of engineering formats.
2. **FFI marshaling breaks arena compilation.** Tree-sitter allocates syntax trees on its own C heap. Lowering equations into DAE arrays means walking wrapper objects across JS↔WASM boundaries and reallocating strings on every incremental edit.

Our compiler frontend flips that model. `@modelscript/dsl` compiles a declarative TypeScript grammar definition directly into a **custom WebAssembly GLR parser (`parser.wasm`) whose Struct-of-Arrays (SoA) Concrete Syntax Tree lives in the exact same linear memory as `DAEBuilder`, Salsa queries, and numeric solvers**. One file defines grammar rules, operator precedences, Monarch tokens, semantic lints, and TGG rules:

```typescript
import { choice, field, language, prec, repeat, semanticToken, seq, token } from "@modelscript/dsl";

export const modelicaDsl = language({
  id: "modelica",
  extensions: [".mo"],
  rules: {
    connect_clause: ($) =>
      seq(
        semanticToken("keyword", "connect"),
        "(",
        field("lhs", $["component_reference"]!),
        ",",
        field("rhs", $["component_reference"]!),
        ")",
      ),
    binary_expr: ($) =>
      prec.left(7, seq(field("left", $["expression"]!), choice("+", "-"), field("right", $["expression"]!))),
    identifier: () => semanticToken("variable", token(/[a-zA-Z_][a-zA-Z0-9_]*/)),
  },
});
```

On real Modelica models scaled from $N = 10$ to $N = 5{,}000$ components, fresh WASM GLR parses scale linearly from `0.06 ms` to `18.51 ms`, while single-edit **incremental re-parses stay at `0.04–0.19 ms`** across the entire curve (**97.4×** faster at $N = 5{,}000$). Across a 200-keystroke burst at $N = 2{,}000$, median re-parse latency is **`0.16 ms`** with bit-for-bit CST parity against fresh parsing.

![Modelica WASM GLR parser fresh vs incremental re-parse scalability](/blog/assets/2026-12-04-introducing-modelscript/parser-scalability.svg)

---

## 2. Live code digital thread: Merkle trees → TGGs → Nelson-Oppen

Legacy digital-thread platforms store trace links inside a **passive database**: one-shot Python or ReqIF exporters push metadata rows with UUID pointers that never understand units, physics equations, or geometric tolerances. Re-running an export script overwrites manual engineering refinements; skipping it leaves stale green checkboxes.

ModelScript maintains links **directly over Git-tracked code**:

<BlogDigitalThreadDiagram />

### Step A — 64-bit content-addressed Merkle CSTs (`strings_merkle.ts`)

Every leaf token and interior CST node inside WASM linear memory carries a deterministic 64-bit Merkle digest `(merkleHigh << 32) | merkleLow`. When an engineer (or RL agent) edits an annotation or expression, bottom-up hashing updates digests strictly along the edited spine to the root in $O(\log N)$ time while untouched components keep identical fingerprints.

### Step B — Bidirectional TGG hyperedges (`tgg-correspondence-indexer.ts`)

Instead of destructive translation scripts, declarative **Triple Graph Grammar (`tggRule`)** rules maintain typed correspondence hyperedges between existing files in native syntax (`@thread` annotations, SysML `subject` bindings, STEP `#entity` foreign keys). When a Merkle digest flips on either side, Salsa invalidates only the affected correspondence tuple—zero global re-indexing, zero overwritten hand edits.

### Step C — Nelson-Oppen theory combination across domain oracles

Synchronized symbols alone don't prove physical safety—a model must satisfy every domain's solver simultaneously. ModelScript runs specialized theory oracles and exchanges deduced equalities and tight interval bounds via **Nelson-Oppen combination** until reaching `ALL SAT` or isolating the exact cross-file conflict:

- `ToleranceStackOracle` — ISO 10303-242 STEP AP242 bilateral GD&T stacks
- `SpatialPhysicsOracle` — ROS 2 URDF kinematic trees and effort envelopes
- `DynamicSimulationOracle` — Modelica RNEA inverse dynamics and continuous DAEs
- `PowerGridOracle` — PSS/E AC power flow and PSCAD 50 Hz EMT constraints
- `ConstraintTheoryOracle` — SysML v2 LRA Simplex requirement verification

---

## 3. Two end-to-end walkthroughs from our landing page

### Walkthrough 1: Surgical robot harmonic drive (`SysML v2` ↔ `URDF` ↔ `Modelica` ↔ `STEP AP242`)

From the homepage coordinator (`robotics-gdt-tolerance`), four files collaborate in Git:

```text
BearingFit_AP242.step           SurgicalArmSpec.sysml              HarmonicDriveDynamics.mo
#12 = PLUS_MINUS_TOLERANCE  ──▶  HarmonicJoint.min_clearance  ◀──  output peak_torque_Nm
(0.015 mm -> 0.028 mm)          >= 0.015 mm [UNSAT: 0.008 mm]       (URDF arm_mass 2.8 kg)
```

1. **STEP GD&T perturbation:** Widening `#12 = PLUS_MINUS_TOLERANCE(0.028, #11)` flips entity `#12`'s 64-bit Merkle digest, invalidates its TGG edge into `HarmonicJoint.min_radial_clearance`, re-evaluates `ToleranceStackOracle` (`[0.008, 0.088] mm`), and propagates that interval into `REQ_HARMONIC_03`—flagging oil-film seizure (`0.008 < 0.015 mm`) and backlash (`0.088 > 0.080 mm`).
2. **Modelica payload overload:** Increasing `payload_mass` from `4.2 kg` to `7.6 kg` in `HarmonicDriveDynamics.mo` invalidates only the RNEA output subgraph, drives `peak_torque_Nm` to `161.9 N.m`, and flags a cross-domain violation against `shoulder_pitch.limit.effort = 140.0` in `SurgicalArm.urdf`.

### Walkthrough 2: Syria 400 kV live bound study (`PSS/E` ↔ `SysML v2` ↔ `PSCAD` ↔ `Report`)

On our Syrian grid reconstruction workspace, editing a bus voltage or line reactance inside `SyriaGrid400kV.raw` re-solves AC power flow (`5.67 ms`), checks short-circuit ratio bounds against `SyriaBadiaSolarIbr.pscx` (`SCR >= 1.5`), updates verification gates in `SyriaReconstructionStudy.sysml`, and refreshes the live charts and verification tables embedded in `ReconstructionReport.md`.

Next in **Part 3**: lowering these multi-domain models through flattening, Pantelides index reduction, interactive BLT & tearing, sparse LU, autodiff, and abstract interpretation over Modelica and C.
