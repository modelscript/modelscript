---
name: ecad-pcb
description: End-to-end KiCad and atopile PCB schematic/layout analysis, autorouting, formal electrical verification, SI/thermal STL export, supply-chain BOM scrubbing, and Gerber/IPC-2581 manufacturing tapeout.
---

# ECAD / PCB Design, Verification & Tapeout Workflow

Use this workflow when analyzing, routing, repairing, or preparing KiCad (`.kicad_pcb`, `.kicad_sch`) or atopile (`.ato`) printed circuit boards for fabrication.

## 1. Board & Schematic Ingestion

1. Analyze KiCad boards or projects with `ecad_kicad_analyze` and atopile hardware descriptions with `ecad_atopile_analyze`.
2. Inspect netlist connectivity, layer stackup, component footprints, and differential pair / impedance constraints.

## 2. Placement, Routing & Automated Repair

1. Run `ecad_kicad_autoroute` for unrouted nets or BGA fanout bottlenecks.
2. When DRC violations (clearance, trace width, silkscreen overlap, unconnected pads) are detected, run `ecad_kicad_repair` or `ecad_kicad_eco_tgg` to synthesize minimal topology-preserving ECO fixes.

## 3. Formal, Signal-Integrity & Thermal Verification

1. Run `ecad_kicad_verify_formal` to prove power-rail isolation, creepage/clearance margins, and pin-mux invariants.
2. Run `ecad_kicad_si_thermal_stl` to evaluate trace impedance, IR drop, and copper thermal dissipation, and export 3D thermal geometry when needed.

## 4. Supply-Chain & DFM Manufacturing Tapeout

1. Run `supply_chain_scrub_bom` to flag obsolete, single-source, or long-lead components and verify RoHS/lifecycle status.
2. Run `ecad_dfm_audit` against target fab house rules (minimum trace/space, annular ring, drill-to-copper).
3. Emit fabrication artifacts via `ecad_generate_manufacturing_bundle` (Gerber RS-274X, Excellon drill, Pick-and-Place CPL, BOM) or `ecad_ipc2581_convert` for unified IPC-2581 Rev B/C interchange.
