---
title: About ModelScript
description: Learn about ModelScript's clean-room WebAssembly compiler, 93 built-in standard libraries, 22-oracle formal verifier, Physical AI RLVR & dataset infrastructure, and air-gapped sovereign appliance.
---

# About ModelScript

ModelScript is an open-core, clean-room WebAssembly compiler, DAE simulation kernel, 22-oracle formal verifier, and **Physical AI verification & dataset platform** unifying **{{metrics.languages}} engineering formats**—from Modelica, SysML v2, and PSS/E to STEP, Simulink, SPICE, KiCad, and AUTOSAR.

---

## Why ModelScript

Modern physical systems—and the AI models learning to design and verify them—hit three walls across disconnected desktop silos: five-figure per-seat vendor license lock-in, cross-domain parameter drift and reward hacking between files, and a lack of unit- and physics-certified training corpora.

ModelScript addresses all three inside one data-oriented compiler architecture:

- **Native WebAssembly GLR Parsers & 93 Clean-Room Standard Libraries:** Every format and built-in standard library compiles directly to zero-I/O WebAssembly—executing identically in browser tabs, CLI pipelines, and 10,000-worker RL clusters without vendor dongles.
- **Salsa Incremental Query Engine & SoA DAE Arena:** Semantic resolution, unit inference, Pantelides index reduction, and BLT tearing run directly in linear memory without AST wrapper overhead.
- **22-Oracle Cross-Format Verification & Anti-Hack RLVR:** Bidirectional Triple Graph Grammars (`tggRule`), `SemanticTheoryCoordinator` (Nelson-Oppen + $\text{CDCL}(\mathcal{T})$), and Relational Zonotopes co-verify geometry, dynamics, grids, units, and firmware—powering both human CI gates and deterministic RLVR rewards (`@modelscript/rlvr-core`, `modelscript-rlvr`, `msx dataset`).

---

## Open Core, Academic Commons & Sovereign Deployment

ModelScript is designed to serve both open academic science and strictly air-gapped industrial or government facilities:

1. **Community & Academic Edition (`AGPL-3.0-or-later`):** Full compiler, 93 clean-room libraries, CLI (`@modelscript/cli`), VS Code / Open VSX extensions, MCP server, `modelscript-rlvr` SDK, `msx dataset` compiler, and WebGPU SLMs—paired with **ModelScript Commons** _(entering research preview on `modelscript.net`)_ for open browsable engineering knowledge and certified pre-train/post-train datasets.
2. **Enterprise Appliance (`ee/`):** Adds zero-egress container deployment (`AIRGAP_ENFORCED=true`), offline Ed25519 cryptographic licensing, SHA-256 stdlib/PDK bundle tamper guards, SAML/OIDC SSO, RBAC, Slurm/Kubernetes HPC sweeps, sovereign Physical AI dataset & RLVR worker clusters, and NERC CIP / FERC CEII / ITAR / FDA 21 CFR Part 11 compliance controls.

---

## Links & Ecosystem

- **Source Code:** [github.com/modelscript/modelscript](https://github.com/modelscript/modelscript)
- **CLI Package:** [`@modelscript/cli` on npm](https://www.npmjs.com/package/@modelscript/cli)
- **IDE Extension:** [Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=modelscript.modelscript) · [Open VSX Registry](https://open-vsx.org/extension/modelscript/modelscript)
- **Governance:** [Trademark Policy](/trademark) · [Terms of Service](/terms) · [Privacy Policy](/privacy) · [Cookie Policy](/cookies) · [Security Policy](/security) · [Contact](/contact)
