---
title: "CAN / CAN-FD-Compatible Signal Database (.dbc)"
description: "@modelscript/can-dbc provides parsing, signal codec generation, bus linting, AUTOSAR ARXML / Modelica export, and DAE lowering for CAN DBC-compatible files."
---

# CAN / CAN-FD-Compatible Signal Database (`.dbc`)

`@modelscript/can-dbc` (`languages/can-dbc`) provides parsing, bit-level signal packing/unpacking, bus timing and bit-layout linting, **AUTOSAR ARXML** ([`@modelscript/autosar`](./autosar.md)) and **Modelica** ([`@modelscript/modelica`](./modelica.md)) projection, and DAE lowering for **CAN DBC-compatible** (`.dbc`) networks.

---

## Supported Extensions & Standards

| Extension | Format                  | Description                                                          |
| :-------- | :---------------------- | :------------------------------------------------------------------- |
| `.dbc`    | CAN / CAN-FD-Compatible | Network nodes (`BU_`), messages (`BO_`), signals (`SG_`), and `VAL_` |

---

## Key Capabilities

### 1. Signal Packing, Scaling & Offset Codec

- Decodes Intel (little-endian) and Motorola (big-endian) signals with signedness, scale, offset, and physical bounds (`[min|max]`).

### 2. Bit-Overlap & Bus Integrity Linting

- Detects overlapping signal bit-ranges inside frames, DLC overflows (> 8 bytes for classical CAN or > 64 bytes for CAN-FD), and undefined transmitter nodes.

<LintRules lang="can-dbc" />

### 3. AUTOSAR ARXML, Modelica & DAE Lowering

- Exports signal dictionaries to AUTOSAR ARXML (`msx dbc to-arxml`), Modelica bus connectors (`msx dbc to-modelica`), and linear DAE state bindings (`msx dbc to-dae`).

---

## CLI Usage

```bash
# Inspect messages, signals, and ECU nodes in a DBC file
msx dbc inspect PowertrainBus.dbc

# Run signal bit-overlap and DLC bounds linting
msx dbc lint PowertrainBus.dbc

# Export DBC signals to Modelica connectors or AUTOSAR ARXML
msx dbc to-modelica PowertrainBus.dbc --out=PowertrainBus.mo
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="can-dbc" />
