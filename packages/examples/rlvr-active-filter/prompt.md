# Active Bandpass Filter Synthesis (Procedural SPICE)

## Objective

Synthesize a single-stage **active bandpass filter** subcircuit in `Filter.cir` (SPICE netlist) implementing `.subckt ActiveFilter in out vcc gnd` that meets the seeded center frequency, quality factor, and midband passband gain specifications while driving an undisclosed downstream load impedance.

This is a **single-turn** RLVR circuit-synthesis task: edit `Filter.cir` and submit your final netlist.

## Seeded Design Parameters

- **Center Frequency (`f_center_hz`)**: `${f_center_hz}` Hz
- **Quality Factor (`q_factor`)**: `${q_factor}` (bandwidth $\Delta f_{-3\text{dB}} = f_0 / Q$)
- **Midband Passband Gain (`gain_db`)**: `${gain_db}` dB ($H_0 = 10^{\text{gain\_db}/20}$)

## Subcircuit Interface

Your submission in `Filter.cir` MUST define:

```spice
.subckt ActiveFilter in out vcc gnd
...
.ends ActiveFilter
```

- `in`: AC signal input node
- `out`: buffered filter output node (must drive an undisclosed resistive load in the 1 kΩ – 10 kΩ range without significant gain drop or frequency shift)
- `vcc`: positive supply rail
- `gnd`: ground reference node (`0`)

## Engineering Constraints

1. **Valid Active Bandpass Topology**: Use a genuine active RC bandpass architecture (e.g., Multiple-Feedback (MFB) or Sallen-Key active bandpass) with at least one active gain element (`E` VCVS or op-amp) and reactive components (`C`). Direct input-to-output shorts or passive-only stubs are rejected.
2. **Connectivity & No Floating Nodes**: Every internal and port node must have a valid DC/AC return path; the `out` node must be actively driven.
3. **AC Frequency Response**:
   - Peak center frequency within `±3%` of `${f_center_hz}` Hz.
   - Midband gain at `f_center_hz` within `±0.5 dB` of `${gain_db}` dB.
   - Measured `-3 dB` quality factor within `±8%` of `${q_factor}`.
   - Clear stopband attenuation at `0.2 * f_center_hz` and `5.0 * f_center_hz`.
4. **Stability & Load Robustness**:
   - Low output impedance (e.g., op-amp output buffer) so the response remains stable and accurate across undisclosed load impedances (`1 kΩ – 10 kΩ`) and `±2%` passive component tolerances.
