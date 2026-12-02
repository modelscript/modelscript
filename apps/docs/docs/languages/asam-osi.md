---
title: "ASAM OSI Sensor Interface (.osi, .json)"
description: "@modelscript/asam-osi provides protobuf/JSON parsing, ISO 8859/8855 ground-truth linting, OpenSCENARIO projection, and DAE lowering for ASAM OSI 3.x."
---

# ASAM OSI Sensor Interface (`.osi`, `.json`)

`@modelscript/asam-osi` (`languages/asam-osi`) provides protobuf and JSON parsing, ISO 8859/8855 sensor and ground-truth linting, **ASAM OpenSCENARIO** ([`@modelscript/openscenario`](./openscenario.md)) projection, and linear DAE lowering for **ASAM Open Simulation Interface (OSI 3.x)** streams.

---

## Supported Extensions & Standards

| Extension | Format                 | Description                                                           |
| :-------- | :--------------------- | :-------------------------------------------------------------------- |
| `.osi`    | ASAM OSI 3.x Protobuf  | Binary `GroundTruth`, `SensorView`, and `SensorData` message streams  |
| `.json`   | ASAM OSI JSON Envelope | JSON-encoded `GroundTruth` frames with moving objects and lane bounds |

---

## Key Capabilities

### 1. Protobuf & JSON Stream Parsing

- Decodes `GroundTruth`, `SensorView`, and `SensorData` frames, extracting host vehicle state, moving traffic objects, stationary landmarks, and lane geometry.

### 2. ISO 8859 / 8855 & Consistency Linting

- Validates monotonic frame timestamps, positive object dimensions, finite kinematics, and host-vehicle reference integrity.

<LintRules lang="asam-osi" />

### 3. OpenSCENARIO Projection & DAE Lowering

- Projects tracked moving objects into **ASAM OpenSCENARIO** trajectories (`msx osi to-xosc`) and lowers kinematic states into `@modelscript/runtime`'s `DAEBuilder`.

---

## CLI Usage

```bash
# Inspect entities and frame statistics in an OSI stream
msx osi inspect GroundTruthTrace.osi

# Lint OSI frame timestamps, object bounds, and host references
msx osi lint GroundTruthTrace.osi

# Lower OSI ground-truth trajectories into a DAE or OpenSCENARIO file
msx osi to-xosc GroundTruthTrace.osi --ego-name=Ego --out=Extracted.xosc
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="asam-osi" />
