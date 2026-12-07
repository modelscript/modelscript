---
name: ecad-design-review
description: Unified hardware design review checklist combining ecad_design_review, schematic/PCB consistency analysis, Nelson-Oppen 8-corner formal verification, high-speed constraint auditing, TGG ECO synchronization, and CEGIS auto-repair.
---

# ECAD Unified Hardware Design Review & Formal Sign-Off

Use this workflow as the mandatory quality gate before manufacturing bundle generation or fabrication ordering.

---

## 1. Unified Design Review (`ecad_design_review`)

1. Run `ecad_design_review` across the schematic, PCB layout, and BOM/datasheet constraints.
2. Triage all findings by severity (`critical` → `error` → `warning` → `info`):
   - Missing decoupling capacitors or bulk capacitance
   - Power-rail shorts, floating inputs, or missing pull-ups on I2C/EN/RESET_N
   - Voltage-level mismatches across IC interfaces
   - Unrouted nets, courtyard overlaps, or missing reference designators/values

---

## 2. Schematic/PCB Analysis & Consistency (`ecad_kicad_analyze`)

1. Run `ecad_kicad_analyze` on `.kicad_pcb` with `pairedSource` set to the `.kicad_sch` (and `includeParasitics: true`).
2. Confirm:
   - Zero critical ERC/DRC lint diagnostics
   - `consistencyDiagnostics` shows zero schematic-to-PCB netlist or footprint mismatches
   - Extracted per-net RLGC, `Z0`, and IPC-2221 ampacity meet design currents

---

## 3. High-Speed Constraints & 8-Corner Formal Proof

1. **Constraint Audit (`ecad_kicad_constraints`)**
   - Supply `constraintsJson` (`HighSpeedConstraintSet`) to audit 2D BEM single-ended impedance targets, differential-pair `Zdiff`/skew, length-matching groups, and XSignal propagation delays.
2. **Nelson-Oppen 8-Corner Formal Verification (`ecad_kicad_verify_formal`)**
   - Verify `targetZ0Ohm` (within `z0TolOhm`), `maxSkewMm`, `maxCrosstalkNext`, and per-net `netCurrentsA` IPC-2221 ampacity across all 8 manufacturing/PVT corners.
   - Require `report.sat === true` and preserve the tamper-evident `proofManifest` for sign-off.

---

## 4. Digital-Thread ECO & CEGIS Auto-Repair

1. **Forward Schematic-to-Board ECO (`ecad_kicad_eco_tgg`)**
   - Build Triple Graph Grammar (TGG) correspondences across schematic, PCB, Modelica, and MCAD anchors.
   - Review `unlinkedSchematicRefs` / `unlinkedBoardRefs` and apply the forward ECO (`applyEco: true`) to keep `.kicad_pcb` synchronized with `.kicad_sch`.
2. **Closed-Loop CEGIS Auto-Repair (`ecad_kicad_repair`)**
   - When `ecad_kicad_verify_formal` returns `sat === false` or DRC/crosstalk/skew violations remain, run `ecad_kicad_repair` (zone pouring, trace width/ampacity sizing, diff-pair length matching, crosstalk spacing) until `converged === true` and `finalSat === true`.

---

## 5. Review Sign-Off Checklist

- [ ] `ecad_design_review` — 0 unresolved critical/error findings.
- [ ] `ecad_kicad_analyze` — 0 `consistencyDiagnostics` mismatches; RLGC/ampacity verified.
- [ ] `ecad_kicad_constraints` — all controlled-impedance, length-match, and diff-pair skew rules pass.
- [ ] `ecad_kicad_verify_formal` — `sat === true` across all 8 corners with valid `proofManifest`.
- [ ] `ecad_kicad_eco_tgg` — schematic, PCB, and MCAD/Modelica thread links clean.

---

## 6. Failure-Recovery Loops

- **Schematic-to-PCB Drift:** Run `ecad_kicad_eco_tgg` (`applyEco: true`) or `ecad_atopile_incremental_eco`, then re-run `ecad_kicad_autoroute` and `ecad_kicad_analyze`.
- **Formal Verification UNSAT (`sat === false`):** Inspect `report.repairs` from `ecad_kicad_verify_formal`, run `ecad_kicad_repair` (adjusting `minTraceWidthMm` or `maxIterations` if needed), and re-verify with `ecad_kicad_verify_formal`.
- **Review Warnings on Supply/Decoupling:** Resolve upstream in `.ato` or constructive tools (`ecad_add_parts`, `ecad_connect_nets`) rather than waiving electrical errors.
