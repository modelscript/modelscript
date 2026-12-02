---
name: embedded-fpga
description: Incremental Verilog/VHDL RTL-to-GDSII tapeout, AIG logic synthesis, SAT-based logic equivalence checking (LEC), affine static timing/thermal closure, and formal safety verification.
---

# Embedded RTL & FPGA/ASIC Verification Workflow

Use this workflow when synthesizing, formally verifying, or closing timing/DRC on Verilog (`.v`, `.sv`) or VHDL (`.vhd`, `.vhdl`) digital hardware designs.

## 1. Workspace Lint & Formal Property Verification

1. Run `workspace_lint` on RTL files to catch width mismatches, latch inference, and undriven nets early.
2. Verify safety assertions, reachability invariants, and MC/DC coverage with `formal_verify_safety_and_mcdc`.

## 2. Stateful Incremental RTL-to-GDSII Tapeout

1. Run `eda_incremental_tapeout` with a persistent `sessionId` and `language: "verilog" | "vhdl"` to execute:
   - Salsa-incremental RTL elaboration and And-Inverter Graph (AIG) synthesis
   - Cone-of-Influence (COI) CDCL SAT Logic Equivalence Checking (`LEC`)
   - Incremental ECO Place & Route (`PnR`)
   - GDSII layout generation & Design Rule Checking (`DRC`)
   - Affine Static Timing Analysis (`STA`) and thermal hotspot bounds
2. Iterate on RTL edits reusing the same `sessionId` so Salsa only re-synthesizes affected cones; call `eda_tapeout_session_reset` when switching top-level modules or floorplan constraints.

## 3. CLI Tapeout & Formal Signoff

- Use `msx tapeout <file> --lec` from the terminal for standalone batch RTL-to-GDSII builds and equivalence proofs.
- Use `msx verify <file>` for standalone formal safety and barrier certificate checks.
