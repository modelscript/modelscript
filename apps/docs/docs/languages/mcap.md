---
title: "MCAP Robotics & ROS 2 Telemetry (.mcap)"
description: "@modelscript/mcap provides binary log reading/writing, CDR message decoding, STL temporal monitoring, OpenSCENARIO extraction, and DAE lowering."
---

# MCAP Robotics & ROS 2 Telemetry (`.mcap`)

`@modelscript/mcap` (`languages/mcap`) provides binary MCAP container parsing and serialization, ROS 2 CDR payload decoding, Signal Temporal Logic (STL) specification monitoring, **ASAM OpenSCENARIO** ([`@modelscript/openscenario`](./openscenario.md)) scenario extraction, and DAE lowering.

---

## Supported Extensions & Standards

| Extension | Format               | Description                                                           |
| :-------- | :------------------- | :-------------------------------------------------------------------- |
| `.mcap`   | Foxglove / ROS 2 Bag | Indexed binary telemetry container with schemas, channels, and chunks |

---

## Key Capabilities

### 1. Chunked Reader, Writer & CDR Codec

- Parses MCAP magic headers, schema/channel records, chunk indexes, and ROS 2 CDR-encoded sensor and odometry messages.

### 2. STL Monitoring & Structural Linting

- Validates container framing, monotonic log timestamps, schema bindings, and evaluates Signal Temporal Logic (STL) bounds over recorded telemetry topics.

<LintRules lang="mcap" />

### 3. OpenSCENARIO Extraction & DAE Replay

- Extracts vehicle trajectories into **ASAM OpenSCENARIO** (`msx mcap to-xosc`) and lowers time-series signals into `@modelscript/runtime` DAE trajectories (`msx mcap to-dae`).

---

## CLI Usage

```bash
# Inspect schemas, channels, and message counts in an MCAP log
msx mcap inspect DriveRun.mcap

# Validate MCAP container framing and timestamp monotonicity
msx mcap lint DriveRun.mcap

# Evaluate an STL safety bound on a telemetry signal
msx mcap stl DriveRun.mcap --signal=/ego/speed --min=0 --max=35
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="mcap" />
