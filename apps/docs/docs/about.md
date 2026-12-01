---
title: About ModelScript
description: Learn about ModelScript's open-core computable digital thread compiler, WebAssembly architecture, and engineering governance.
---

# About ModelScript

ModelScript is an open-core compiler, simulation kernel, and formal verification platform unifying **{{metrics.languages}} engineering formats**—from Modelica, SysML v2, and ReqIF to SPICE, OpenSCAD, STEP, KiCad, AUTOSAR, and domain solvers—into a single computable digital thread.

---

## Why ModelScript

Modern cyber-physical systems span dozens of disconnected desktop tools: requirements live in ReqIF or Word, architecture lives in SysML, circuits live in SPICE or KiCad, thermal/fluid plant models live in Modelica or RELAP5, and mechanical CAD lives in STEP. Translating parameters manually across boundaries introduces drift, unit mismatches, and late integration failures.

ModelScript solves this with a unified, data-oriented compiler architecture:

- **Native WebAssembly GLR Parsers:** Every engineering format parses directly into linear memory both on the desktop/CI CLI (`msx`) and inside browser Web Workers with zero server round-trips.
- **Salsa Incremental Query Engine & DAE Arena:** Semantic resolution, unit inference, and Differential-Algebraic Equation (DAE) lowering run over struct-of-arrays arenas without heavy object allocations.
- **Cross-File SMT Theory Coordination:** The `SemanticTheoryCoordinator` propagates physical invariants, unit conversions, and tolerance budgets across heterogeneous model files in real time.

---

## Open Core & Deployment Model

ModelScript is built to run wherever engineering teams work—from laptops and browsers to sovereign, air-gapped facilities:

1. **Community Edition (`AGPL-3.0-or-later`):** Full compiler, CLI (`@modelscript/cli`), VS Code / Open VSX extensions, MCP server, and local simulation runtime.
2. **Enterprise Edition (`ee/`):** Adds offline Ed25519 cryptographic licensing, air-gapped intranet deployment (`AIRGAP_ENFORCED=true`), NERC CIP / FERC CEII / FDA 21 CFR Part 11 compliance controls, SAML/SSO, RBAC, and Slurm HPC scheduling.

---

## Links & Ecosystem

- **Source Code:** [github.com/modelscript/modelscript](https://github.com/modelscript/modelscript)
- **CLI Package:** [`@modelscript/cli` on npm](https://www.npmjs.com/package/@modelscript/cli)
- **IDE Extension:** [Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=modelscript.modelscript) · [Open VSX Registry](https://open-vsx.org/extension/modelscript/modelscript)
- **Governance:** [Trademark Policy](/trademark) · [Terms of Service](/terms) · [Privacy Policy](/privacy) · [Cookie Policy](/cookies) · [Security Policy](/security) · [Contact](/contact)
