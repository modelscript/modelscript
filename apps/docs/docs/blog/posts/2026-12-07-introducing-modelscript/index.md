---
title: "Introducing ModelScript: Democratizing Digital Engineering and Trustworthy Physical AI"
slug: introducing-modelscript
date: 2026-12-07
author: omar
tags: [launch, modelica, digital-engineering, physical-ai, wasm]
featured: true
draft: false
aiDisclosure: [Carbon, Neon]
description: "Open-source, web-native editing, simulation, and formal verification for digital engineering and trustworthy Physical AI across {{metrics.languages}} languages and formats."
ogAlt: "Introducing ModelScript — web-native editing, simulation, and formal verification for digital engineering and trustworthy Physical AI"
social:
  twitter: >-
    Bismillah. ModelScript is in public preview: a polyglot web platform with TGGs & a semantic theory coordinator for editing, simulating & verifying Modelica, SysML v2, PSS/E, PSCAD, OWL 2 & more. Run the live 3-DOF robot arm in the post.
  linkedin: |
    In the name of Allah, the Compassionate, the Merciful. In October I presented ModelScript at the American Modelica & FMI Conference 2026 at Georgia Tech. Over coffee breaks between sessions, two questions kept surfacing together: why are engineering models still trapped inside proprietary vendor silos, and how can anyone trust a physical model an AI wrote?

    Today ModelScript enters public preview—a polyglot, web-native platform uniting editing, multi-domain simulation, and formal verification for digital engineering and trustworthy Physical AI. Powered by Triple Graph Grammars (TGGs) and a semantic theory coordinator across {{metrics.languages}} languages and formats—including Modelica, SysML v2, PSS/E, PSCAD, and OWL 2—it lets students, engineers, open research labs, and regulated industrial teams author, simulate, and verify physical systems right in a browser tab, in Git CI, or completely offline.

    Open the launch post to run the 3-DOF Modelica robot arm live in your browser via WebAssembly—with zero install and zero vendor lock-in—and read why I built ModelScript and where it is headed next.
  hashtags: [ModelScript, PhysicalAI, DigitalEngineering, Modelica, SysMLv2, OpenSource, WebAssembly]
---

<script setup>
import { useWorkbenchUrls } from "../../../.vitepress/theme/util/network";

const { studioUrl } = useWorkbenchUrls();
</script>

<BlogLiveEditor
  lang="modelica"
  poster-light="/blog/assets/2026-12-07-introducing-modelscript/robot-arm-light.webp"
  poster-dark="/blog/assets/2026-12-07-introducing-modelscript/robot-arm-dark.webp"
  title="3-DOF Robotic Packing Cell (RoboticArmMultiBody.mo)"
  description="Modelica Standard Library robot arm (rotational servo dynamics with MultiBody visualization) with three PID servo loops, conveyor indexing, and a live 3D pick-and-place scene—compiled, verified, and simulated locally in your browser."
  domain="Modelica · Rotational · Controls"
  figure="Figure 1"
  hint="Click to launch the workbench. Explore the schematic in Diagram, inspect the equations in Code, plot joint trajectories in Simulation, and watch the pick-and-place cycle in 3D—then try changing a servo gain in Code to see live diagnostics update as you type."
  caption="The landing-page Modelica workbench, running locally in browser WebAssembly with zero install."
/>

In the name of Allah, the Compassionate, the Merciful. In October I presented ModelScript at the [American Modelica & FMI Conference 2026](https://modelica.org/events/american2026/) at Georgia Tech. My paper, [_ModelScript: Rethinking the Digital Thread with a Web-Native, Polyglot Compiler for Modelica, SysML v2 & Beyond_](https://modelica.org/events/american2026/files/AmericanModelicaFMI2026_Proceedings_Part1_p1-152.pdf), made a straightforward case: digital engineering keeps fragmenting because models are treated as isolated vendor artifacts rather than living, plain-text code that an open toolchain can compile and verify.

What stayed with me most from Atlanta were the conversations over coffee breaks between sessions. Two themes kept surfacing together. First, engineering knowledge remains far too hard to access, share, and build upon—students, independent builders, and research teams regularly hit a wall of monolithic desktop installs, opaque file formats, and strict vendor lock-in just to inspect or simulate a model. Second, nearly everyone was experimenting with AI for engineering, and nearly everyone was wrestling with a version of the same question: _how do you actually trust a physical model or controller that an AI wrote?_

Those discussions kept pointing toward a shared realization: both challenges trace back to the same architectural gap. Open engineering collaboration and trustworthy Physical AI depend on the exact same foundation—an open, portable environment free from vendor lock-in where engineers and AI agents alike can author models, simulate real physics, and formally verify every change against requirements and governing equations.

**ModelScript delivers that foundation: one polyglot, web-native platform for editing, simulating, and formally verifying physical systems across both digital engineering and Physical AI.** Entering public preview today across **{{metrics.languages}} languages and formats** (**{{metrics.engineeringLanguages}} engineering formats**)—including **Modelica**, **SysML v2**, **PSS/E**, **PSCAD**, and **OWL 2**—ModelScript pairs bidirectional **[Triple Graph Grammars (TGGs)](/architecture/tgg)** with a **[semantic theory coordinator](/architecture/theory-coordinator)**, running open-source and client-side in a browser tab while bringing the exact same runtime to the CLI, automated CI gates, and Physical AI training pipelines.

---

## Why I Built ModelScript

Modern software—and the wave of coding AI built on top of it—moved rapidly because source code is plain text, open repositories let anyone study and extend real systems, and developers and AI agents share accessible environments for editing and checking changes without proprietary vendor lock-in.

Cyber-physical engineering never had a web-native foundation like that—even though physical systems demand far stricter mathematical and physical guarantees than ordinary software, where formal verification is rare. While formal methods remained a specialist niche (chip design, avionics, railway and other safety-critical systems), multi-domain engineering stayed fragmented:

- **Walled gardens and vendor lock-in:** Designing real hardware spans system dynamics, requirements, circuits, CAD geometry, and control software. Too often, engineering models sit trapped inside closed formats, multi-gigabyte desktop installations, and single-vendor ecosystems—locking teams into rigid toolchains and shutting out students, independent builders, and open research labs from inspecting or reproducing a design.
- **Disconnected multi-domain silos:** Requirements live in one tool, physics models in a second, mechanical tolerances in a third, and firmware in a fourth. Because each tool speaks its own proprietary dialect, whenever one team updates an assumption, downstream models quietly drift out of sync.
- **No ground-truth loop for Physical AI:** AI models trained on raw text or single happy-path plots routinely produce designs that look convincing on screen while violating dimensional units, conservation laws, actuator limits, or safety margins in the real world. Without a fast, portable compiler, formal verifier, and physics simulator in the loop, teams can neither scale Physical AI training nor trust AI-assisted engineering changes in production.

I built ModelScript to close that gap at the root: one open, self-contained platform uniting web-native editing, multi-domain physics simulation, and formal verification of requirements and constraints—running locally in the browser, in CI, and in automated verification pipelines.

---

## Try It Live: The Robot Arm From the Landing Page

Rather than only describing what web-native digital engineering feels like, I embedded the live Modelica workbench from the ModelScript homepage directly below.

Nothing heavy downloads while you read. When you click the card above, ModelScript boots locally inside your browser tab via WebAssembly and opens `RoboticArmMultiBody.mo`—a 3-DOF articulated robotic packing cell built with the Modelica Standard Library (rotational servo dynamics with MultiBody 3D visualization), where three PID servo drives (base yaw, shoulder pitch, and elbow pitch) pick soda cans off an indexing conveyor and place them into a packing box.

Behind that single click is the full ModelScript architecture running live:

- **Local and web-native, with zero install:** The parser, bundled Modelica Standard Library, schematic generator, simulator, 3D multibody viewer, and formal verifier execute client-side inside your browser tab. Your model never needs to leave your machine just to be compiled or simulated.
- **Live authoring, not passive viewing:** `Diagram`, `Code`, `Simulation`, `3D`, and `Inspector` are synchronized projections of one live in-memory model. Change a parameter or component in code and watch diagnostics, trajectories, and 3D motion respond directly.
- **One portable runtime everywhere:** The exact WebAssembly runtime powering the widget above also runs locally via the `msx` CLI, inside Git pull-request checks, behind AI coding agents, and across headless Python workers for Physical AI training.

---

## What ModelScript Unlocks

Whether you are designing hardware by hand, teaching a controls course, or training the next generation of Physical AI systems, ModelScript delivers three core capabilities:

### 1. Democratized Polyglot Digital Engineering Without Vendor Lock-In

Engineering knowledge should be as portable and reproducible as a web link or a Git repository. ModelScript is **polyglot** by design, supporting **{{metrics.languages}} languages and formats**—from **Modelica** and **SysML v2** to **PSS/E**, **PSCAD**, **OWL 2**, electronics, and CAD—alongside **[{{metrics.cleanroomStdlibs}} built-in standard libraries](/guide/cleanroom-standard-libraries)** implemented from open standards and published specifications.

- **Share runnable models anywhere:** Embed interactive schematics, simulations, and 3D views directly in documentation, coursework, design reviews, or issue reports—anyone with a browser can inspect and run them locally without installing heavyweight desktop CAE suites.
- **Keep multi-domain designs aligned with TGGs:** Using **[Triple Graph Grammars (TGGs)](/architecture/tgg)**, ModelScript maintains bidirectional structural consistency, while the type system and theory coordinator check units, interfaces, and requirements across Modelica, SysML v2, PSS/E, PSCAD, OWL 2, and control code inside one Git-native workspace and CI pipeline—rather than locking your digital thread into a single vendor's database.

### 2. Verifiable Ground Truth for AI-Assisted Engineering and Physical AI

Returning to the question from those coffee breaks at Georgia Tech—_how do you trust a model an AI wrote?_—you don't take an AI's word for it. You put a deterministic compiler, **semantic theory coordinator**, and physics verifier directly in the loop so every proposal is checked against governing equations, ontologies, and requirements.

- **AI coding agents grounded in physics and semantics:** ModelScript exposes **{{metrics.mcpTools}} MCP tools** backed by its **[semantic theory coordinator](/architecture/theory-coordinator)**, unifying **{{metrics.theoryOracles}} formal verification oracles** across physics, power-grid dynamics (PSS/E and PSCAD), system architecture (SysML v2), and formal ontologies (OWL 2). Agents in your editor can parse, lint, verify, and simulate real engineering behavior before proposing a change, rather than guessing syntax or physics.
- **Parallel verification for Physical AI training:** Because the toolchain is self-contained and deterministic, teams can run thousands of parallel simulation and verification workers—evaluating candidate controllers across operating corners, catching unsafe shortcuts, and curating Physical AI datasets whose designs have passed formal constraint checks.

### 3. Open for the Public Commons, Air-Gapped for Regulated Teams

Democratizing Physical AI has to serve two very different worlds: public researchers who need open, reproducible access, and regulated organizations whose designs can never leave their perimeter.

- **For students, educators, and open AI labs:** ModelScript's core toolchain is open source (`AGPL-3.0-or-later`). Alongside it, I am bringing **ModelScript Commons** into research preview—an open, browsable engineering library and formally verified dataset ecosystem built so university labs and independent builders can advance Physical AI on open standards, free from proprietary data silos and vendor lock-in.
- **For corporate, utility, aerospace, and government teams:** Many of the engineers I spoke with over coffee at AMC work in regulated sectors sitting on decades of validated internal models governed by ITAR, EAR, FERC CEII, NERC CIP, or strict confidentiality rules. For them, the **[ModelScript Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance)** runs the entire compiler, CI verification gate, simulation runner, and internal Physical AI data pipeline completely offline inside their own network, with zero internet egress.

---

## Get Started

If you were at AMC 2026 at Georgia Tech and we spoke over a coffee break, thank you—your questions, candid feedback, and healthy skepticism helped shape this public preview. If you weren't there, the fastest way to experience what I built is to click the [live robot arm workbench](#try-it-live-the-robot-arm-from-the-landing-page) above and start experimenting.

From there:

- **Engineers, Educators & Students:** Open the full browser IDE at <a :href="studioUrl">ModelScript Studio</a>, follow the [Getting Started guide](/guide/getting-started), or browse all [supported languages](/languages/overview).
- **AI Builders & University Research Labs:** Connect coding agents with [AI Agents & MCP](/guide/ai-agents), explore [RLVR Environments & Datasets](/guide/rlvr-and-slm), or email [contact@modelscript.org](mailto:contact@modelscript.org) for academic preview access to **ModelScript Commons**.
- **Enterprise & Regulated R&D Teams:** Deploy offline inside your own firewall with the [Air-Gapped Enterprise Appliance](/guide/air-gapped-appliance)—explore [30-day pilots & pricing](/pricing) or reach out at [sales@modelscript.org](mailto:sales@modelscript.org) · [RSS](/blog/rss.xml) · [Atom](/blog/atom.xml)
