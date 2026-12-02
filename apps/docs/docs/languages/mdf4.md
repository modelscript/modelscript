---
title: "ASAM MDF4 Measurement Data (.mf4, .mdf)"
description: "@modelscript/mdf4 provides ASAM MDF4 binary block parsing/writing, CAN frame decoding, STL monitoring, and DAE lowering for vehicle test logs."
---

# ASAM MDF4 Measurement Data (`.mf4`, `.mdf`)

`@modelscript/mdf4` (`languages/mdf4`) provides **ASAM MDF 4.x** binary block parsing and serialization, bus-logged CAN frame decoding with `.dbc` databases ([`@modelscript/can-dbc`](./can-dbc.md)), Signal Temporal Logic (STL) checking, and DAE trajectory lowering.

---

## Supported Extensions & Standards

| Extension      | Format           | Description                                                         |
| :------------- | :--------------- | :------------------------------------------------------------------ |
| `.mf4`, `.mdf` | ASAM MDF 4.x/3.x | Binary measurement data blocks (`ID`, `HD`, `DG`, `CG`, `CN`, `DT`) |

---

## Key Capabilities

### 1. Block-Level MDF4 Parser & Writer

- Reads header, channel groups, channel conversions, and data blocks without regex scanning.

### 2. CAN Bus Decoding & Validation

- Decodes raw CAN frames stored in MDF4 channels against a Vector `.dbc` file (`msx mdf4 decode-can`) and checks channel metadata and monotonic timebases.

<LintRules lang="mdf4" />

### 3. STL Monitoring & DAE Lowering

- Evaluates STL signal bounds directly against recorded channels (`msx mdf4 stl`) and lowers measurement signals into DAE state tables (`msx mdf4 to-dae`).

---

## CLI Usage

```bash
# Inspect channel groups and signal definitions in an MDF4 recording
msx mdf4 inspect DynoSweep.mf4

# Lint MDF4 block layout and time-channel monotonicity
msx mdf4 lint DynoSweep.mf4

# Decode logged CAN frames using a Vector DBC file
msx mdf4 decode-can DynoSweep.mf4 --dbc=PowertrainBus.dbc
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="mdf4" />
