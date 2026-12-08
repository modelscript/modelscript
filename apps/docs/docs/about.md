---
title: About ModelScript
description: Learn about ModelScript's clean-room WebAssembly compiler, {{metrics.cleanroomStdlibs}} built-in standard libraries, {{metrics.theoryOracles}}-oracle formal verifier, Physical AI RLVR & dataset infrastructure, and air-gapped sovereign appliance.
---

# About ModelScript

> **Democratizing digital engineering and trustworthy Physical AI — from requirements to hardware.**

ModelScript is an open-core, clean-room WebAssembly compiler, DAE simulation kernel, {{metrics.theoryOracles}}-oracle formal verifier, and **Physical AI verification & dataset platform** unifying **{{metrics.engineeringLanguages}} engineering formats**—from Modelica, SysML v2, and PSS/E to STEP, Simulink, SPICE, KiCad, and AUTOSAR.

---

## Why Democratize Digital Engineering and Trustworthy Physical AI?

Modern physical systems—and the AI models learning to design and verify them—hit three structural walls across disconnected desktop silos:

1. **The Vendor-Seat & Dongle Wall:** Five-figure per-seat licenses and proprietary binary blobs lock engineering knowledge out of universities, startups, CI pipelines, and browser collaboration.
2. **The Cross-Domain Drift & Reward-Hacking Wall:** When requirements, multiphysics, CAD, and firmware live in unconnected files, parameters drift silently—and RL policies exploit single-simulator boundaries.
3. **The Unverified & Locked Data Wall:** Public AI research lacks unit-checked, physics-verified engineering corpora, while regulated enterprises hold decades of proprietary models that can never leave air-gapped enclaves.

ModelScript breaks all three inside one clean-room compiler architecture from requirements to hardware:

- **Native WebAssembly GLR Parsers & {{metrics.cleanroomStdlibs}} Clean-Room Standard Libraries:** Every format and built-in standard library compiles directly to zero-I/O WebAssembly—executing identically in browser tabs, CLI pipelines, and 10,000-worker RL clusters without vendor dongles.
- **Salsa Incremental Query Engine & SoA DAE Arena:** Semantic resolution, unit inference, Pantelides index reduction, and BLT tearing run directly in linear memory without AST wrapper overhead.
- **{{metrics.theoryOracles}}-Oracle Cross-Format Verification & Anti-Hack RLVR:** Bidirectional Triple Graph Grammars (`tggRule`), `SemanticTheoryCoordinator` (Nelson-Oppen + $\text{CDCL}(\mathcal{T})$), and Relational Zonotopes co-verify geometry, dynamics, grids, units, and firmware—powering both human CI gates and deterministic RLVR rewards (`@modelscript/rlvr-core`, `modelscript-rlvr`, `msx ml-dataset`).

---

## Open Core, Academic Commons & Sovereign Deployment

ModelScript is designed to serve both open academic science and strictly air-gapped industrial or government facilities:

1. **Community & Academic Edition (`AGPL-3.0-or-later`):** Full compiler, {{metrics.cleanroomStdlibs}} clean-room libraries, CLI (`msx` via GHCR Docker or source), hosted IDE (**ModelScript Studio**) and downloadable CI `.vsix` builds, MCP server, `modelscript-rlvr` SDK, `msx ml-dataset` compiler, and WebGPU SLMs—paired with **ModelScript Commons** _(entering research preview on `modelscript.net`)_ for open browsable engineering knowledge and certified pre-train/post-train datasets.
2. **Enterprise Appliance (`ee/`):** Adds zero-egress container deployment (`AIRGAP_ENFORCED=true`), offline Ed25519 cryptographic licensing, SHA-256 stdlib/PDK bundle tamper guards, SAML/OIDC SSO, RBAC, Slurm/Kubernetes HPC sweeps, sovereign Physical AI dataset & RLVR worker clusters, and NERC CIP / FERC CEII / ITAR / FDA 21 CFR Part 11 compliance controls.

---

## Links & Ecosystem

- **Source Code:** [github.com/modelscript/modelscript](https://github.com/modelscript/modelscript)
- **Container Images (CD from `main`):** [`ghcr.io/modelscript/*:latest`](https://github.com/orgs/modelscript/packages)
- **Hosted IDE & CI VSIX Builds:** [ModelScript Studio](https://modelscript.net/studio) · [GitHub Actions CI (`modelscript-vsix`)](https://github.com/modelscript/modelscript/actions/workflows/ci.yml)
- **Governance:** [Trademark Policy](/trademark) · [Terms of Service](/terms) · [Privacy Policy](/privacy) · [Cookie Policy](/cookies) · [Security Policy](/security) · [Contact](/contact)
