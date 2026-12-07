---
title: "Why We Ditched Tree-sitter and Passive PLM Databases: WASM GLR, Merkle Trees, TGGs & Nelson-Oppen"
slug: compiled-digital-thread-glr-merkle-tgg-nelson-oppen
date: 2026-12-06
author: omar
tags: [architecture, glr, merkle-trees, tgg, nelson-oppen, digital-thread, rlvr, wasm]
featured: false
draft: true
description: "Inside ModelScript's compiler frontend and cross-format RLVR verifier: WASM GLR parsing, 64-bit Merkle CSTs, TGGs, and 22 Nelson-Oppen theory oracles."
ogAlt: "ModelScript Architecture — WASM GLR, Merkle Trees, TGGs, and 22-Oracle Nelson-Oppen Verification"
social:
  twitter: >-
    Why we replaced Tree-sitter and passive PLM trace tables with a shared WASM GLR linear-memory CST, 64-bit Merkle trees, Triple Graph Grammars, and 22 Nelson-Oppen oracles for cross-format RLVR.
  linkedin: |
    Most digital-thread tools—and single-simulator Physical AI pipelines—fail because engineering models sit behind opaque vendor files synced by fragile one-shot glue scripts.

    In Part 2 of our 5-part launch series, we walk through how ModelScript compiles {{metrics.languages}} engineering formats inside one shared WebAssembly index to prevent cross-domain reward hacking:
    • Why we built a declarative WASM GLR parser (`@modelscript/dsl`) instead of Tree-sitter (0.16–0.19 ms incremental re-parse at N = 5,000, zero FFI copies)
    • 64-bit bottom-up Merkle CST digests (`strings_merkle.ts`) for O(log N) dirty subtree invalidation
    • Bidirectional Triple Graph Grammar (`tggRule`) hyperedges + Nelson-Oppen / CDCL(T) theory combination across 22 specialized domain oracles on our Surgical Robot Harmonic Drive (SysML v2 ↔ URDF ↔ Modelica ↔ STEP AP242)
  hashtags: [Compilers, WebAssembly, PhysicalAI, FormalVerification, SysMLv2, ModelScript]
---

In [Part 1](/blog/2026-12-04-introducing-modelscript), we showed how ModelScript unlocks Physical AI across **{{metrics.languages}} engineering formats** by turning multi-domain physics into fast, anti-hack RLVR rewards.

None of that works if the compiler treats each file as an isolated silo—or spends milliseconds copying AST wrapper objects back and forth across a JS/C FFI bridge on every RL rollout step. Here is how the compiler frontend and cross-language verification coordinator actually work under the hood.

---

## 1. Custom WASM GLR parsing & `@modelscript/dsl` (Why not Tree-sitter)

Early prototypes hit two structural walls with Tree-sitter:

1. **Engineering grammars are genuinely ambiguous.** Modelica (`name` vs. `type_specifier` vs. matrix slicing), Fortran fixed-form columns, SysML v2 contextual keywords, and SPICE deck continuations require unbounded lookahead or Generalized LR (GLR) fork/merge. Tree-sitter forces those conflicts into hundreds of lines of hand-maintained C `scanner.c` code per language—untenable across {{metrics.languages}} engineering formats.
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

## 2. Cross-format verification for engineers & RLVR: Merkle trees → TGGs → 22-Oracle Nelson-Oppen

Legacy digital-thread platforms store trace links inside a **passive database**: one-shot Python or ReqIF exporters push metadata rows with UUID pointers that never understand units, physics equations, or geometric tolerances. Re-running an export script overwrites manual refinements; skipping it leaves stale green checkboxes—and gives an RL policy free rein to exploit cross-file blind spots.

ModelScript maintains links **directly over Git-tracked code**:

<BlogDigitalThreadDiagram />

### Step A — 64-bit content-addressed Merkle CSTs (`strings_merkle.ts`)

Every leaf token and interior CST node inside WASM linear memory carries a deterministic 64-bit Merkle digest `(merkleHigh << 32) | merkleLow`. When an engineer or RL agent edits an annotation or expression, bottom-up hashing updates digests strictly along the edited spine to the root in $O(\log N)$ time while untouched components keep identical fingerprints.

### Step B — Bidirectional TGG hyperedges (`tgg-correspondence-indexer.ts`)

Instead of destructive translation scripts, declarative **[Triple Graph Grammar](/architecture/tgg) (`tggRule`)** rules maintain typed correspondence hyperedges between existing files in native syntax (`@thread` annotations, SysML `subject` bindings, STEP `#entity` foreign keys). When a Merkle digest flips on either side, Salsa invalidates only the affected correspondence tuple—zero global re-indexing, zero overwritten hand edits.

### Step C — Nelson-Oppen + $\text{CDCL}(\mathcal{T})$ across 22 domain theory oracles

Synchronized symbols alone do not prove physical safety—a design must satisfy every domain's mathematics simultaneously. [`SemanticTheoryCoordinator`](/architecture/theory-coordinator) orchestrates **22 specialized `TheoryOracle` engines** across ontological, dimensional, structural, geometric, continuum, circuit, grid, and continuous-safety domains, tightening shared interval bounds $I^{(k+1)}(x)$ monotonically and exchanging deduced equalities via **Nelson-Oppen combination**:

- **Geometry, CAD & Continuum (`spatial_physics`):** `ToleranceStackOracle` (ISO 10303-242 STEP AP242 bilateral GD&T stacks), `SpatialPhysicsOracle` (3D B-Rep clearance & ROS 2 URDF effort envelopes), `MotionSafetyOracle`, `CaeContractOracle` (FEA von Mises & CFD drag bounds), `PressureVesselOracle` (ASME BPVC VIII-1), and `MarineMooringTheoryOracle` (DNV-OS-E301).
- **Systems, Dimensional, Grid & Ontological (`constraint` / `ontology`):** `OntologyTheoryOracle` (BFO 2020 + IOF Core OWL 2 DL reasoning), `DimensionalTheoryOracle` (7-D SI matrix), `CausalizationTheoryOracle` (Hopcroft-Karp & Pantelides DAE balance), `FlowAlgebraOracle` (Kirchhoff/D'Alembert conservation), `EntailmentTheoryOracle` (assume-guarantee contracts), `ConstraintTheoryOracle` (SysML v2 LRA intervals), `PowerGridTheoryOracle` (AC power flow & IEEE 2800 ride-through), and `TelecomTheoryOracle`.
- **Dynamics, UQ, Abstract Domains & SMT (`continuous_safety` / `abstract_domain` / `custom`):** `AbstractDomainOracle` (Zone & Octagon DBMs), `SafetyTheoryOracle` (Control Barrier Functions & Taylor flowpipes), `PassivityTheoryOracle` (Touchstone/SPICE passivity), `UqTheoryOracle` (PCE & conformal UQ), `ProbabilisticModelCheckingOracle` (ROBDD SIL/ASIL fault trees), `ArrayTheoryOracle`, `BitVectorTheoryOracle`, and `StringTheoryOracle`.

Whenever any shared interval collapses to $I(x) = \emptyset$, $\text{CDCL}(\mathcal{T})$ extracts a minimal **cross-file conflict clause**—giving both human reviewers and RLVR policies exact, causal line-level diagnostics across formats.

---

## 3. End-to-end walkthrough: Surgical robot harmonic drive (`SysML v2` ↔ `URDF` ↔ `Modelica` ↔ `STEP AP242`)

From the homepage coordinator (`robotics-gdt-tolerance`), four files collaborate in Git:

```text
BearingFit_AP242.step           SurgicalArmSpec.sysml              HarmonicDriveDynamics.mo
#12 = PLUS_MINUS_TOLERANCE  ──▶  HarmonicJoint.min_clearance  ◀──  output peak_torque_Nm
(0.015 mm -> 0.028 mm)          >= 0.015 mm [UNSAT: 0.008 mm]       (URDF arm_mass 2.8 kg)
```

1. **STEP GD&T perturbation:** Widening `#12 = PLUS_MINUS_TOLERANCE(0.028, #11)` flips entity `#12`'s 64-bit Merkle digest, invalidates its TGG edge into `HarmonicJoint.min_radial_clearance`, re-evaluates `ToleranceStackOracle` (`[0.008, 0.088] mm`), and propagates that interval into `REQ_HARMONIC_03`—flagging oil-film seizure (`0.008 < 0.015 mm`) and backlash (`0.088 > 0.080 mm`).
2. **Modelica payload overload:** Increasing `payload_mass` from `4.2 kg` to `7.6 kg` in `HarmonicDriveDynamics.mo` invalidates only the RNEA output subgraph, drives `peak_torque_Nm` to `161.9 N.m`, and flags a cross-domain violation against `shoulder_pitch.limit.effort = 140.0` in `SurgicalArm.urdf`.

```bash
# Run multi-domain formal verification across Modelica, SysML v2, and STEP artifacts
msx verify SystemRequirement HarmonicDriveDynamics.mo SurgicalArmSpec.sysml BearingFit_AP242.step

# Audit cross-language BFO 2020 / IOF Core port & category consistency
msx verify --ontology --shacl=advisory HarmonicDriveDynamics.mo SurgicalArmSpec.sysml
```

Up next in **Part 3**: lowering these multi-domain models through arena flattening, Pantelides index reduction, interactive BLT & tearing, sparse LU, autodiff, and abstract interpretation over Modelica and C—followed by **Part 4** (93 clean-room standard libraries & the live Syria 400 kV Grid study) and **Part 5** (Democratized Physical AI Commons & certified datasets).
