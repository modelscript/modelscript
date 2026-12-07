---
name: ecad-pcb
description: End-to-end ECAD hub covering code-first atopile/Zener capture, datasheet scanning, constructive KiCad PCB layout, async HITL jobs, SI/PI/thermal/EM & firmware co-simulation, formal verification, design review, DFM/supply-chain sign-off, and fab tapeout.
---

# ECAD / PCB Hardware Engineering Hub

Use this hub workflow for end-to-end printed circuit board engineering—from datasheet extraction and code-first schematic capture (`.ato` / `.zen`) through constructive layout, physics/firmware simulation, formal verification, and turnkey fabrication tapeout.

For deep domain procedures, follow the 5 modular sub-skills:

- **[atopile-language](../atopile-language/SKILL.md)** — Canonical `.ato` DSL syntax, MNA DAE analysis, `.zen` import, KiCad-to-atopile reverse extraction, and incremental ECOs.
- **[zener-language](../zener-language/SKILL.md)** — Native Diode Zener (`.zen` Starlark) elaboration with loops/functions/`@stdlib`, MNA DAE lowering, and direct PCB compilation.
- **[ecad-datasheet-reader](../ecad-datasheet-reader/SKILL.md)** — PDF & text IC datasheet extraction, pin role & abs-max verification, page citations, decoupling & I2C pull-up rules.
- **[ecad-spice-testbench](../ecad-spice-testbench/SKILL.md)** — Touchstone S-parameters, 2D electro-thermal & STL robustness, IBIS channel eyes, 3D via EM, SPICE/Modelica checks, and MCU firmware co-simulation.
- **[ecad-design-review](../ecad-design-review/SKILL.md)** — Unified hardware design review, schematic/PCB consistency, Nelson-Oppen 8-corner formal verification, high-speed constraints, TGG ECOs, and CEGIS auto-repair.
- **[ecad-layout-tapeout](../ecad-layout-tapeout/SKILL.md)** — Constructive PCB authoring, async jobs with HITL clarification, local KiCad sync & CRDT collab, 3D enclosure, BOM scrubbing, DFM, panelization, and fab ordering.

---

## Lifecycle Workflow

### 1. Datasheet Ingestion & Part Selection

1. Extract IC pinouts, supply ratings, and recommended passives with `ecad_scan_datasheet_pdf` (PDF with page citations) or `ecad_parse_datasheet` (raw text).
2. Search verified reusable hardware blocks and JLCPCB/distributor inventory with `ecad_search_parts`.
   → _Sub-skill:_ `ecad-datasheet-reader`

### 2. Code-First Capture & Bidirectional Conversion

1. Author modular hardware in `.ato` (`module`, `component`, `signal`, `new`, `~`/`~>`, `assert`) or import `.zen` circuits with `ecad_import_zener`.
2. Elaborate netlists, BOM, worst-case tolerance `assert` lints, and MNA DAE balance with `ecad_atopile_analyze`.
3. Compile `.ato` or verified `blockId` modules to placed/routed KiCad boards via `ecad_atopile_to_pcb`, update existing boards via `ecad_atopile_incremental_eco`, or lift legacy KiCad boards into `.ato` via `ecad_kicad_to_atopile`.
   → _Sub-skill:_ `atopile-language`

### 3. Constructive Layout, Async Jobs & Collaboration

1. Build or edit boards constructively: `ecad_create_board` → `ecad_set_outline` → `ecad_add_parts` → `ecad_connect_nets` → `ecad_move_parts` / `ecad_place_parts` → `ecad_kicad_autoroute` → `ecad_pour_zones`, or synthesize end-to-end from a prompt with `ecad_synthesize_board`.
2. For long-running synthesis/routing jobs or human-in-the-loop (HITL) architectural decisions, orchestrate via `ecad_start_job`, `ecad_get_job`, `ecad_answer_question`, and `ecad_cancel_job`.
3. Launch the board in the IDE (`ecad_open_in_ide`), sync diffs with local KiCad (`ecad_local_kicad_sync`), or merge multiplayer CRDT edits (`ecad_pcb_collab`).
   → _Sub-skill:_ `ecad-layout-tapeout`

### 4. Physics, Signal Integrity & Firmware Co-Simulation

1. Evaluate Touchstone `.s2p`/`.s4p` S-parameters, 2D electro-thermal temperature rise, and STL PDN droop/overshoot robustness with `ecad_kicad_si_thermal_stl`.
2. Simulate high-speed PRBS-7 eye diagrams across PVT corners with `ecad_kicad_ibis_channel` and audit via stub resonances with `ecad_kicad_via_em`.
3. Co-simulate MCU Arduino/C sketches against virtual LEDs, buttons, 128x64 OLED, and VCD net waveforms with `ecad_simulate_firmware`.
   → _Sub-skill:_ `ecad-spice-testbench`

### 5. Unified Design Review, Formal Proofs & Repair

1. Run `ecad_design_review` for comprehensive multi-axis ERC/DRC/power/BOM findings, alongside `ecad_kicad_analyze` for netlist, RLGC/Z0 parasitics, and schematic-to-PCB consistency.
2. Prove 8-corner formal electrical bounds with `ecad_kicad_verify_formal` and audit 2D BEM net classes/skew with `ecad_kicad_constraints`.
3. Synchronize schematic-to-board deltas via `ecad_kicad_eco_tgg`, run closed-loop CEGIS auto-repair via `ecad_kicad_repair`, and optionally emit RLVR datasets via `ecad_kicad_rlvr_dataset`.
   → _Sub-skill:_ `ecad-design-review`

### 6. Enclosure, Supply-Chain, DFM & Fab Tapeout

1. Generate a clearance-checked parametric 3D STEP enclosure with port cutouts via `ecad_generate_enclosure`.
2. Scrub BOM risk and pricing with `supply_chain_scrub_bom` and `ecad_kicad_supply_chain`.
3. Pass `ecad_dfm_audit`, panelize with `ecad_kicad_panelize`, emit IPC-6012/A-610 drawings with `ecad_kicad_fab_drawing`, generate Gerber/Excellon/ODB++/IPC-2581/CPL artifacts via `ecad_generate_manufacturing_bundle` and `ecad_ipc2581_convert`, then quote and validate turnkey orders with `ecad_fab_quote` and `ecad_fab_order` (`dryRun: true` first).
   → _Sub-skill:_ `ecad-layout-tapeout`

---

## Complete ECAD Tool Index (47 Tools)

| Stage                       | Tools                                                                                                                                                                                                                                               |
| :-------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Datasheets & Search**     | `ecad_scan_datasheet_pdf`, `ecad_parse_datasheet`, `ecad_search_parts`                                                                                                                                                                              |
| **Atopile & Zener**         | `ecad_atopile_analyze`, `ecad_atopile_to_pcb`, `ecad_atopile_incremental_eco`, `ecad_kicad_to_atopile`, `ecad_import_zener`, `ecad_zener_analyze`, `ecad_zener_to_pcb`                                                                              |
| **Constructive Layout**     | `ecad_create_board`, `ecad_set_outline`, `ecad_add_parts`, `ecad_connect_nets`, `ecad_move_parts`, `ecad_place_parts`, `ecad_kicad_autoroute`, `ecad_pour_zones`, `ecad_synthesize_board`                                                           |
| **Jobs & IDE Sync**         | `ecad_start_job`, `ecad_get_job`, `ecad_answer_question`, `ecad_cancel_job`, `ecad_open_in_ide`, `ecad_local_kicad_sync`, `ecad_pcb_collab`                                                                                                         |
| **SI / PI / EM / Firmware** | `ecad_kicad_si_thermal_stl`, `ecad_kicad_ibis_channel`, `ecad_kicad_via_em`, `ecad_simulate_firmware`                                                                                                                                               |
| **Review & Formal**         | `ecad_design_review`, `ecad_kicad_analyze`, `ecad_kicad_verify_formal`, `ecad_kicad_constraints`, `ecad_kicad_eco_tgg`, `ecad_kicad_repair`, `ecad_kicad_rlvr_dataset`                                                                              |
| **Enclosure, BOM & Fab**    | `ecad_generate_enclosure`, `supply_chain_scrub_bom`, `ecad_kicad_supply_chain`, `ecad_dfm_audit`, `ecad_kicad_panelize`, `ecad_kicad_fab_drawing`, `ecad_generate_manufacturing_bundle`, `ecad_ipc2581_convert`, `ecad_fab_quote`, `ecad_fab_order` |
