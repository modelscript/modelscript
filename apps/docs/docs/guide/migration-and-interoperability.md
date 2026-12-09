---
title: Coexistence & Migration Guides
description: Day-1 coexistence playbooks to keep PSS/E, PSCAD, MagicDraw/Cameo, Dymola, Simulink, KiCad, and LTspice for authoring while adding ModelScript CI gating, digital-thread verification, and HPC sweeps.
---

# Coexistence & Migration Guides

Engineering organizations rarely replace incumbent desktop authoring tools overnight. ModelScript is designed for **Day-1 Coexistence**: keep your existing GUI tools for interactive model authoring while adding ModelScript in Git CI/CD and HPC clusters for automated **format-compatible** linting, regulatory compliance gating, cross-domain verification, and large-scale parameter sweeps.

Because ModelScript ships **{{metrics.cleanroomStdlibs}} built-in cleanroom standard libraries** ([Cleanroom Standard Libraries](/guide/cleanroom-standard-libraries)) and native WASM GLR parsers, your CI runners do **not** require vendor desktop installations or floating GUI licenses to parse, lint, flatten, or simulate committed artifacts.

```mermaid
flowchart LR
    Incumbent["Incumbent Authoring GUI (PSS/E, PSCAD, Cameo, Dymola, Simulink, KiCad, LTspice)"] -->|"Commit Native Files to Git"| Repo["Git Repository (.raw, .pscx, .mdzip, .mo, .slx, .kicad_sch, .cir)"]
    Repo -->|"PR / MR Trigger"| CIGate["ModelScript Headless CI (msx ci gate / msx gatekeeper)"]
    Repo -->|"1,000-100,000 Cases"| Sweep["ModelScript Sharded HPC (msx sweep run / msx uq)"]
    CIGate -->|"SARIF, JUnit, Dossier"| PR["Pull Request Status and Audit Archive"]
    Sweep -->|"CSP-Strict HTML and CSV"| PR
```

---

## 1. PSS/E / PSCAD-Compatible CI + ISO Gatekeeper & N-1 Sweeps

**Keep PSS/E and PSCAD** for utility planner case building and EMT schematic capture. Add ModelScript's **PSS/E- and PSCAD-compatible** toolchain to automate NERC MOD-032 / PRC-024 / IEEE Std 2800-2022 screening on every submission, run sharded $N-1$ contingency and SCR/LVRT sweeps, and optionally project cases to Modelica-compatible/SSP models for open co-simulation.

### Day-1 Coexistence Workflow

1. **Pre-Commit & PR Linting**: Validate `.raw`, `.dyr`, and `.pscx` files headlessly without opening GUI sessions.
2. **Automated 5-Stage ISO Gatekeeper**: Run the Model Quality Test (MQT) pipeline (MOD-032 completeness, flat-start drift, weak-grid SCR stability, IEEE 2800 LVRT/HVRT, and EMT-vs-RMS parity) locally via `msx gatekeeper` or via `POST /api/v1/grid-gatekeeper/evaluate` (see [CI/CD & GitHub Actions](/guide/ci-cd#8-live-power-grid-iso-gatekeeper-post-apiv1grid-gatekeeper-evaluate)).
3. **Sharded $N-1$ & SCR/LVRT Sweeps**: Offload 1,000–100,000 contingency or weak-grid cases using the `psse-n1` and `pscad-scr-lvrt` templates ([Sharded Polyglot HPC Sweeps](/guide/hpc-batch-sweeps)).

```bash
# 1. Lint PSS/E power flow / dynamics and PSCAD EMT schematics in CI
msx psse lint grid/BaseCase.raw --dyr grid/Plant.dyr
msx pscad lint grid/SolarPlant_250MW.pscx

# 2. Run IEEE Std 2800-2022 ride-through screening & 5-stage ISO Gatekeeper
msx pscad verify-ieee2800 grid/SolarPlant_250MW.pscx --tstop 3.0 --step 20us -o ieee2800.json
msx gatekeeper evaluate submissions/Plant_Submittal.zip --interconnection Western --mva 250 --kv 230 --out scorecard.json

# 3. Turnkey Power Grid CI gate with SARIF 2.1.0, JUnit XML, and SHA-256 dossier
msx ci gate ./grid --preset power-grid --sarif results.sarif --junit junit.xml --dossier dossier.json

# 4. Sharded N-1 contingency and SCR/LVRT sweeps
msx sweep run ./grid --template psse-n1 --samples 1000 --shard-size 100 --max-parallel 8 --target appliance --report-html n1-sweep.html
```

### Progressive Migration Path (Optional)

When you are ready to unify RMS and EMT studies in open standards, project PSS/E and PSCAD models into OpenIPSL Modelica or SSP 1.0 containers:

```bash
msx psse to-modelica grid/BaseCase.raw --out models/GridBase.mo
msx pscad export-modelica grid/SolarPlant_250MW.pscx --out models/SolarPlant.mo
msx pscad export-ssp grid/GridInterconnection.pswx --out dist/GridInterconnection.ssp
```

---

## 2. MagicDraw / Cameo-Compatible (`.mdzip`) + SysML v2 / ReqIF CI

**Keep MagicDraw / Cameo Systems Modeler** for SysML 1.x architectural diagramming and DOORS/Polarion ReqIF exchanges. Add ModelScript's **MagicDraw/Cameo-compatible** CLI in CI to enforce structural/traceability lints directly on `.mdzip`, `.mdxml`, and `.reqif` exports, verify requirements against physics decks, and publish SysML v2-compatible REST representations.

### Day-1 Coexistence Workflow

1. **Direct `.mdzip` & `.reqif` Inspection in CI**: Run `msx magicdraw lint` (rules `M9921`–`M9934`) and `msx reqif lint` on exported models in Git without Teamwork Cloud licenses on build agents.
2. **Requirements-to-Physics Verification**: Execute `msx reqif verify` against simulation decks or `msx ci gate --preset mbse` to catch orphaned requirements, unit mismatches, and broken `@satisfies` links on pull requests.
3. **ALM Synchronization**: Pull requirements incrementally from IBM DOORS Next, Jama Connect, PTC Codebeamer, or Siemens Polarion into Git-tracked `.sysml` artifacts using `msx sync pull` ([ALM & API Integration](/guide/alm-integration)).

```bash
# 1. Inspect and lint MagicDraw / Cameo archives directly in CI
msx magicdraw inspect architecture/FlightControl.mdzip
msx magicdraw lint architecture/FlightControl.mdzip --json

# 2. Lint and verify ReqIF 1.2 requirements against simulation cases
msx reqif lint requirements/SystemSpecs.reqif
msx reqif verify requirements/SystemSpecs.reqif --psse grid/BaseCase.raw

# 3. Run the turnkey MBSE gate across .mo, .sysml, .reqif, and .ssp files
msx ci gate ./architecture --preset mbse --sarif mbse.sarif --junit mbse-junit.xml --dossier mbse-dossier.json
```

### Progressive Migration Path (Optional)

Translate SysML 1.x `.mdzip` archives and `.reqif` documents into textual OMG SysML v2 (`.sysml`), ReqIF 1.2, or Modelica (`.mo`) whenever teams adopt Git-native SysML v2 workflows:

```bash
msx magicdraw to-sysml architecture/FlightControl.mdzip --out sysml/FlightControl.sysml
msx magicdraw to-modelica architecture/FlightControl.mdzip --out models/FlightControl.mo
msx reqif to-sysml requirements/SystemSpecs.reqif --contract-policy ears --out sysml/SystemSpecs.sysml
```

---

## 3. Modelica / Simulink-Compatible Headless CI & SSP UQ

**Keep Dymola or MATLAB/Simulink** on engineer workstations for interactive block-diagram editing. Add ModelScript's **Modelica- and Simulink-compatible** engine as your license-free headless Linux CI verifier, cross-platform FMI 2.0/3.0 FMU builder (including WASM FMUs and in-WASM CPU emulation for legacy vendor `.dll`/`.so` FMUs), and uncertainty quantification (UQ) engine.

### Day-1 Coexistence Workflow

1. **Zero-Seat-Cost Headless CI**: Lint Modelica (`.mo`) and Simulink (`.slx`/`.mdl`) models, run formal contract proofs (`msx verify --format sarif`), and detect breaking connector changes (`msx pr-diff --breaking-only`) on standard Linux runners.
2. **Universal FMI 2.0 / 3.0 & SSP Co-Simulation**: Package Modelica models into FMI 3.0 WASM/C99 FMUs (`msx fmu`) or import existing vendor FMUs (`msx import-fmu`) for closed-loop CI checks ([Export & Exchange Formats](/reference/export-formats)).
3. **Uncertainty Quantification & Sharded Co-Sim Sweeps**: Quantify parameter sensitivity and failure probabilities via `msx uq` (`fosm`, `unscented`, `sobol`, `pce`, `form`, `sorm`, `subset`, `pbox`) or dispatch 10,000-case SSP/Modelica sweeps via `msx sweep run`.

```bash
# 1. Lint Modelica and Simulink models headlessly in CI
msx lint ./models
msx simulink lint controls/SuspensionControl.slx

# 2. Formally verify safety contracts and emit SARIF for GitHub Code Scanning
msx verify BrakingController models/BrakingController.mo --format sarif --report results.sarif

# 3. Export FMI 3.0 Co-Simulation FMU (with WASM + C99) or wrap an external FMU
msx fmu BrakingController models/BrakingController.mo --fmi-version 3 --type cs --wasm --output dist/BrakingController.fmu
msx import-fmu vendor/PlantFMU.fmu -o models/PlantWrapper.mo

# 4. Run Sobol UQ locally or sharded SSP/Modelica sweeps on HPC
msx uq BrakingController models/BrakingController.mo --method sobol --params "mu:uniform:0.6:0.9,mass:gaussian:1500:75" --samples 500 --format json
msx sweep run ./models --template ssp-cosim-uq --samples 2000 --shard-size 200 --max-parallel 16 --target hpc --report-html ssp-uq.html
```

### Progressive Migration Path (Optional)

Convert Simulink `.slx`/`.mdl` diagrams into acausal Modelica (`msx simulink to-modelica`) or synchronize edits bidirectionally (`msx simulink sync`):

```bash
msx simulink to-modelica controls/SuspensionControl.slx --out models/SuspensionControl.mo
```

---

## 4. KiCad / LTspice + ModelScript PCB DRC/ERC & PVT Corner Sweeps

**Keep KiCad (Eeschema/Pcbnew) and LTspice** for schematic capture, PCB layout, and interactive analog probing. Add ModelScript in CI to enforce automated ERC, PCB DRC, schematic-to-layout consistency checks, IPC-2581 handoff generation, and Process-Voltage-Temperature (PVT) / component-tolerance Monte Carlo sweeps.

### Day-1 Coexistence Workflow

1. **Headless ERC, DRC & Netlist Consistency**: Catch floating pins, differential-pair skew violations (`--max-skew`), solder-mask bridge violations, and schematic-vs-PCB netlist drift on every commit without launching X11/Wayland GUI sessions.
2. **SPICE Netlist Linting & Transient Verification**: Lint and simulate `.cir`/`.sp` netlists headlessly (`msx spice lint`, `msx spice simulate`) and export JSON/CSV waveforms for automated pass/fail assertions.
3. **PVT Corner & Component Tolerance Sweeps**: Scale SPICE PVT corner sweeps (`spice-pvt`) and KiCad component-tolerance sweeps (`kicad-tolerance`) across multi-core runners or HPC shards.

```bash
# 1. Run KiCad schematic ERC, PCB DRC, and schematic-to-PCB consistency checks
msx kicad lint hardware/PowerStage.kicad_sch --format json
msx kicad drc hardware/PowerStage.kicad_pcb --max-skew 0.25 --format json
msx kicad consistency hardware/PowerStage.kicad_sch hardware/PowerStage.kicad_pcb --format json

# 2. Lint and simulate SPICE / LTspice netlists headlessly
msx spice lint circuits/BuckConverter.cir
msx spice simulate circuits/BuckConverter.cir --analysis tran --tstep 1e-6 --tstop 4e-3 --format json --out sim-tran.json

# 3. Turnkey PCB & Hardware CI gate (KiCad + SPICE + Atopile)
msx ci gate ./hardware --preset pcb --sarif pcb.sarif --junit pcb-junit.xml --dossier pcb-dossier.json

# 4. Sharded SPICE PVT corner and KiCad tolerance sweeps
msx sweep run ./circuits --template spice-pvt --samples 1000 --shard-size 250 --max-parallel 4 --target local --report-html pvt-corners.html
```

### Progressive Migration Path (Optional)

Bridge schematics and analog circuits into Modelica for coupled electro-thermal system simulation, or export IPC-2581 manufacturing packages directly in CI:

```bash
msx kicad to-spice hardware/PowerStage.kicad_sch --out circuits/PowerStage.cir
msx spice to-modelica circuits/PowerStage.cir --out models/PowerStage.mo
msx kicad to-ipc2581 hardware/PowerStage.kicad_pcb --out dist/PowerStage.xml
```

---

## Summary Matrix: Incumbent Tools vs. ModelScript CI/HPC Role

| Incumbent Tooling     | Committed Artifacts                       | Day-1 CI Gate Command                                         | Day-1 HPC Sweep Template       | Optional Migration Command                     |
| :-------------------- | :---------------------------------------- | :------------------------------------------------------------ | :----------------------------- | :--------------------------------------------- |
| **PSS/E & PSCAD**     | `.raw`, `.dyr`, `.pscx`                   | `msx ci gate --preset power-grid` & `msx gatekeeper evaluate` | `psse-n1`, `pscad-scr-lvrt`    | `msx psse to-modelica`, `msx pscad export-ssp` |
| **MagicDraw / Cameo** | `.mdzip`, `.mdxml`, `.reqif`              | `msx ci gate --preset mbse` & `msx magicdraw lint`            | `modelica-uq`                  | `msx magicdraw to-sysml`, `msx reqif to-sysml` |
| **Dymola / Simulink** | `.mo`, `.slx`, `.mdl`, `.ssp`, `.fmu`     | `msx verify --format sarif` & `msx pr-diff --breaking-only`   | `modelica-uq`, `ssp-cosim-uq`  | `msx simulink to-modelica`, `msx fmu`          |
| **KiCad / LTspice**   | `.kicad_sch`, `.kicad_pcb`, `.cir`, `.sp` | `msx ci gate --preset pcb` & `msx kicad drc`                  | `spice-pvt`, `kicad-tolerance` | `msx kicad to-spice`, `msx spice to-modelica`  |
