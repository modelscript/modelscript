---
title: "Digital EDA & Open PDK Streaming"
description: "Unified Digital EDA RTL-to-GDSII pipeline (@modelscript/eda) and streamable open-source PDK manifests (SKY130A, GF180MCU D, IHP SG13G2)."
---

# Digital EDA & Open PDK Streaming

ModelScript provides an end-to-end digital hardware design, formal verification, and RTL-to-GDSII physical tapeout pipeline in **`@modelscript/eda`**, paired with thin streamable open-source Process Design Kit (PDK) providers.

---

## 1. Unified Digital EDA Engine (`@modelscript/eda`)

`packages/eda/` implements a modular digital design stack over Verilog, VHDL, and EDIF sources:

- **HDL / Netlist IR (`@modelscript/eda/ir`)**: Unified RTL and gate-level intermediate representation extracted from Verilog, VHDL, and EDIF.
- **Logic Synthesis (`@modelscript/eda/synth`)**: And-Inverter Graph (AIG) construction and technology-mapped standard-cell synthesis.
- **Physical Design & Tapeout (`@modelscript/eda/pnr`, `@modelscript/eda/backends`)**: Floorplanning, electrostatic placement, clock tree synthesis, routing, GDSII generation, CAD overlays, and LibreLane backend integration.
- **Industry Formats (`@modelscript/eda/formats`)**: Parsers and emitters for LEF/DEF, Liberty (`.lib`), SDC timing constraints, and SPEF parasitics.
- **Timing & Formal Verification (`@modelscript/eda/sta`, `@modelscript/eda/formal`)**: Affine static timing analysis (STA), cone-of-influence SAT Logic Equivalence Checking (LEC), and IC3/PDR FSM verification.
- **Signoff & Simulation (`@modelscript/eda/signoff`, `@modelscript/eda/waveform`, `@modelscript/eda/diagrams`)**: LVS/DRC checks, electro-thermal analysis, statistical yield UQ, 4-state VCD/STL waveform simulation, and 2D schematic/FSM diagram builders.

---

## 2. Streamable Open-Source PDKs

Rather than bundling gigabytes of foundry Liberty, LEF, and GDSII files into Git or npm, ModelScript splits each PDK into a lightweight manifest and cell-mapping package that lazily streams required cell byte ranges (`.mslef`, `.mslib`, `.msgds`) via HTTP `Range` requests (honoring `MSX_PDK_MIRROR_URL`):

| Package                       | Path                      | Foundry / Process                   |
| :---------------------------- | :------------------------ | :---------------------------------- |
| `@modelscript/pdk-sky130`     | `packages/pdk-sky130`     | SkyWater SKY130A (130 nm CMOS)      |
| `@modelscript/pdk-gf180mcu`   | `packages/pdk-gf180mcu`   | GlobalFoundries GF180MCU D (180 nm) |
| `@modelscript/pdk-ihp-sg13g2` | `packages/pdk-ihp-sg13g2` | IHP SG13G2 BiCMOS (130 nm)          |

```ts
import { runRtlToGdsiiTapeoutWithPdk } from "@modelscript/eda/pdk";
import { createSky130PdkProvider } from "@modelscript/pdk-sky130";

const provider = createSky130PdkProvider();
const result = await runRtlToGdsiiTapeoutWithPdk(verilogSource, provider, {
  trackId: "sky130_fd_sc_hd",
  cornerId: "tt_025C_1v80",
});
```

---

## 3. CLI & MCP Integration

- **PDK Cache & Manifests (`msx pdk`)**: Manage open-source PDK manifests, lazy streaming cache, and offline track bundles (`msx pdk --help`).
- **RTL-to-GDSII Tapeout (`msx tapeout`)**: Synthesize, formally verify (SAT LEC), place, route, and export Verilog or VHDL RTL to binary GDSII (`msx tapeout cpu.v --pdk sky130A`).
- **Incremental MCP Tapeout**: AI agents can run Salsa-incremental RTL-to-GDSII sessions via `eda_incremental_tapeout` and `eda_tapeout_session_reset`.
