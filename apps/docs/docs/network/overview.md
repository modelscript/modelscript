---
title: "ModelScript Network Overview"
description: "ModelScript Network (modelscript.net) is a federated engineering network and cloud platform extending ModelScript's compiler and solvers into a collaborative web workspace."
---

# ModelScript Commons & Network Overview

**ModelScript Network** (`modelscript.net`) is the collaborative web workspace and **ModelScript Commons** layer built on top of ModelScript's clean-room WebAssembly compiler, {{metrics.cleanroomStdlibs}} standard libraries, and {{metrics.theoryOracles}}-oracle formal verifier.

> [!NOTE]
> **Research Preview & Air-Gapped Separation:**
> Community, Wikipedia-style class encyclopedia, and open dataset/RLVR benchmark surfaces on `modelscript.net` are **entering research preview** for public, academic, and open-source teams (`ModelScript Editor` and `ModelScript Studio` are live today). Regulated corporate, utility, aerospace, and government teams requiring strict zero-egress isolation deploy the **[Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance)** (`AIRGAP_ENFORCED=true`, `FEDERATION_MODE=disabled`), where external federation and outbound network calls are disabled at startup.

---

## What is ModelScript Commons & Network?

While **ModelScript** provides the headless command-line toolchain (`msx`), WebAssembly GLR parsers, linear-memory DAE solvers, and `modelscript-rlvr` / `msx ml-dataset` SDKs, **ModelScript Network** provides the web-hosted collaboration and open-science commons layer:

1. **Wikipedia-Style Package & Class Encyclopedia _(Preview)_:** Browsable registry and class explorer rendering inheritance trees, typed ports, flattened equations, parametric SVG schematics, and 3D previews across [{{metrics.cleanroomStdlibs}} clean-room standard libraries](/guide/cleanroom-standard-libraries) and published packages (`msx stdlib`).
2. **Certified Pre-Train & Post-Train Dataset Commons _(Preview)_:** Packaging open and crowdsourced `dataset-pretrain` and `dataset-posttrain` shards audited through 4 formal compiler gates, `sealed_test` decontamination, **MLCommons Croissant** metadata, and explicit `allowPretrain` / `allowPosttrain` nutrition labels.
3. **Scholarly Citations & Literature Graph (`/references`):** Integrated OpenAlex, Crossref, BibTeX, and RIS bibliographic links tying peer-reviewed literature (`[@cite_key]`) directly to executable models, parameters, and verification cases.
4. **Interactive Browser Workbenches (`/editor`, `/studio`):** Zero-install Monaco editing, client-side WebAssembly simulation, equation-level DAP debugging, SVG schematic layout, and Three.js 3D CAD visualization.
5. **Digital Thread Explorer:** Cross-domain hypergraph navigation connecting requirements (`@satisfies`), tests (`@verifies`), scholarly references, and multi-physics artifacts.
6. **Personal Activity Git Vault & Reproducible Snapshots:** User-owned signed Git vaults and verifiable SHA-256 public commons SQLite snapshots for data sovereignty and offline Git portability.
7. **Cloud HPC & Optional ActivityPub Federation:** Optional Slurm HPC dispatch and W3C ActivityPub peer collaboration across independent research nodes (completely disabled in Air-Gapped Enterprise Appliances).

---

## Architectural Separation: ModelScript Engine vs. ModelScript Network

The monorepo maintains a clear boundary between the engine and the platform:

```
┌────────────────────────────────────────────────────────────────────────┐
│                     ModelScript Network (apps/)                        │
│   • apps/web: React 19 SPA (modelscript.net, /editor, /references)       │
│   • apps/api: Express, GraphQL, SPARQL, Git Smart HTTP, ActivityPub   │
├────────────────────────────────────────────────────────────────────────┤
│             Enterprise Edition (ee/ — LicenseRef-Enterprise)           │
│   • @modelscript/ee: SSO/SAML, RBAC, Slurm HPC, NERC CIP, Historian   │
├────────────────────────────────────────────────────────────────────────┤
│            ModelScript Open-Core Engine (packages/, languages/)        │
│   • packages/runtime: SoA DAE arena, BLT, Salsa query engine           │
│   • packages/simulate: SUNDIALS CVODE/IDA, WebGPU solver               │
│   • packages/dsl: WASM GLR parser compiler, TGG graph rewriting        │
│   • languages/*: {{metrics.languages}} engineering & scientific domain parsers  │
└────────────────────────────────────────────────────────────────────────┘
```

The ModelScript engine is designed to be completely headless and can run inside the CLI (`msx`), inside local Node.js environments, or embedded directly inside the browser using WebAssembly. ModelScript Network is the cloud platform that hosts, shares, and coordinates these computations.

---

## Platform Surfaces

| Surface                  | Route               | Description                                                                                            |
| :----------------------- | :------------------ | :----------------------------------------------------------------------------------------------------- |
| **Home & Feeds**         | `/home`, `/explore` | ActivityPub engineering posts on ModelScript Network, reproducible simulation models, and discussions. |
| **ModelScript Editor**   | `/editor`           | Dual-pane Monaco editor and live simulation canvas powered by client-side WebAssembly.                 |
| **ModelScript Studio**   | `/studio`           | VS Code Web & desktop extension workbench with LSP intelligence and DAP simulation debugger.           |
| **Scholarly References** | `/references`       | OpenAlex / DOI / BibTeX citation manager and literature-to-model traceability graph.                   |
| **Package Registry**     | `/packages`         | Search, publish, and inspect versioned engineering libraries with dependency trees.                    |
| **Digital Thread**       | `/thread`           | Visual hypergraph explorer tracing requirements and Triple Graph Grammar correspondences.              |
| **Personal Git Vault**   | `/settings`         | Cloneable, signed Git repository backing all personal models, simulations, and scholarly records.      |
| **Administration**       | `/admin`            | Instance governance, moderation queues, S2S federation policies, and database backups.                 |
| **Setup Wizard**         | `/setup`            | First-boot guided configuration for initializing standalone or enterprise nodes.                       |

---

## Replacing Legacy Desktop Workflows

ModelScript Network serves as the collaborative platform layer designed to systematically displace the file silos, seat-tax barriers, and isolated environments of legacy first-party engineering tools (Dassault Systèmes Dymola and Cameo, MathWorks Simulink, Manitoba Hydro PSCAD, and SLB OLGA).

For a detailed analysis of the 5-stage adoption wedge (Zero-Install Review, Cross-Domain Digital Thread, Git-Native CI/CD, Executable Decision Records, and Cloud HPC Offload) and tool-specific displacement playbooks, see the [Workflow Replacement Guide](/network/workflow-replacement).
