---
name: ecad-spice-testbench
description: Pre- and post-layout electrical verification covering Touchstone S-parameters, coupled 2D electro-thermal & STL robustness, IBIS PRBS-7 eye diagrams, 3D via EM discontinuities, SPICE/Modelica testbenches, and MCU firmware co-simulation.
---

# ECAD SPICE, SI/PI, Thermal, EM & Firmware Testbench

Use this workflow to verify analog/power behavior, high-speed signal integrity (SI), power delivery networks (PDN/PI), electro-thermal limits, via discontinuities, and embedded firmware against the actual PCB netlist.

---

## 1. Pre-Layout SPICE & Modelica Circuit Verification

1. **MNA DAE & Analog/Power Balance (`ecad_atopile_analyze`)**
   - Elaborate `.ato` power stages, voltage dividers, RC filters, and decoupling networks with `ecad_atopile_analyze` to check MNA DAE node/equation consistency (`varCount === eqCount`) and worst-case tolerance `assert` compliance.
2. **SPICE & Modelica System Co-Simulation**
   - Validate transient startup, LDO/buck ripple, and thermal/electromechanical coupling using ModelScript's SPICE/Modelica DAE solvers, binding board nets to system-level Modelica paths via `ecad_kicad_eco_tgg` (`modelicaPrefix`).

---

## 2. Post-Layout SI / PI / Thermal / STL (`ecad_kicad_si_thermal_stl`)

Run `ecad_kicad_si_thermal_stl` on the routed `.kicad_pcb` (`mode: "all"` or targeted `"touchstone" | "thermal" | "stl"`):

1. **Touchstone S-Parameters (`mode: "touchstone"`)**
   - Specify `netA` (for 2-port `.s2p` insertion/return loss `S21`/`S11`) and optional coupled neighbor `netB` (for 4-port `.s4p` NEXT/FEXT crosstalk).
2. **Coupled 2D Electro-Thermal (`mode: "thermal"`)**
   - Supply realistic `ambientTempC` (e.g. `25` or `45`) and `defaultCurrentA` to verify copper trace Joule heating and hotspot temperature rise stay within FR4 Tg and component limits.
3. **STL PDN & Signal Robustness (`mode: "stl"`)**
   - Specify `maxDroopV` (e.g. `0.15` V on 3.3V rail) and `maxOvershootV` (e.g. `0.3` V).
   - Confirm `stl.allSatisfied === true` and positive `stl.minRobustness`.

---

## 3. High-Speed IBIS Channel Eye Simulation (`ecad_kicad_ibis_channel`)

For high-speed interfaces (DDR, SPI > 40 MHz, USB, Ethernet, PCIe, LVDS):

1. Provide `.ibs` buffer model text (`ibisSource`), `driverModelName`, optional `receiverModelName`, `dataRateGbps`, and routed `channelLengthMm` (plus `channelZ0Ohm`, `attenuationDbPerMmAt10GHz`).
2. Sweep all three PVT corners (`corner: "typ"`, `"min"`, `"max"`).
3. Verify adequate eye height and eye width margin at the worst-case (`min`/`max`) corner.

---

## 4. 3D Full-Wave Via & Stub Resonance Audit (`ecad_kicad_via_em`)

For multi-layer boards carrying fast edges:

1. Run `ecad_kicad_via_em` with target `nyquistGHz` and optional `targetSignalNets`.
2. Inspect coaxial discontinuity impedance steps and quarter-wave stub resonance frequencies; confirm stub resonance lies safely above `nyquistGHz`.

---

## 5. Firmware-in-the-Loop Hardware Co-Simulation (`ecad_simulate_firmware`)

Validate MCU pin mapping and peripheral logic before ordering PCBs:

1. Pass the routed `.kicad_pcb` and Arduino/C-subset sketch (`setup()`/`loop()`) to `ecad_simulate_firmware` with `durationMs` and optional `buttonStates` (e.g. `{"SW1": true}`).
2. Inspect `leds`, `serialOutput`, `oledTextLines`, `netStates`, and exported `vcd` waveforms to confirm GPIO polarity, I2C/SPI pin wiring, and active-low reset/button logic match the schematic.

---

## 6. Failure-Recovery Loops

- **PDN Droop or Overshoot (`stl.allSatisfied === false`):** Widen power traces, add copper ground pour (`ecad_pour_zones`), or add bulk/HF decoupling capacitors (`ecad_add_parts` / `.ato` ECO), then re-run `ecad_kicad_si_thermal_stl`.
- **Thermal Hotspot Exceeds Limit:** Increase copper width or stitch thermal vias; re-check with `ecad_kicad_si_thermal_stl` (`mode: "thermal"`).
- **Closed IBIS Eye / Skew Violation:** Tighten trace impedance/length matching (`ecad_kicad_constraints`) or run `ecad_kicad_repair`, then re-simulate `ecad_kicad_ibis_channel`.
- **Via Stub Resonance Below Nyquist:** Move high-speed signals to outer layers or minimize stub length; re-audit with `ecad_kicad_via_em`.
- **Firmware Pin Mismatch:** Fix net assignments in `.ato` (`ecad_atopile_incremental_eco`) or KiCad nets (`ecad_connect_nets`) and re-run `ecad_simulate_firmware`.
