---
title: "INTERSECT Reservoir Simulation (.ixf, .ixpy, .data)"
description: "@modelscript/intersect provides Schlumberger INTERSECT .ixf block parsing, IxPy field-management linting, DAE lowering, and Modelica projection."
---

# INTERSECT Reservoir Simulation (`.ixf`, `.ixpy`, `.data`)

`@modelscript/intersect` (`languages/intersect`) provides Schlumberger **INTERSECT** reservoir simulation and `IxPy` Python field-management support for ModelScript, extending `@modelscript/eclipse`.

---

## Supported Extensions

| Extension | Format                       | Description                                                                                                                        |
| :-------- | :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `.ixf`    | INTERSECT Input File         | Structured `MODEL_DEFINITION`, `FIELD_MANAGEMENT`, `RESERVOIR_MODEL`, `SURFACE_NETWORK`, `WELL_CONSTRAINT`, and `FM_ACTION` blocks |
| `.ixpy`   | IxPy Field Management Script | Embedded or sidecar Python field-management logic                                                                                  |
| `.data`   | ECLIPSE-Compatible Deck      | Base reservoir grid and PVT definitions                                                                                            |

---

## Key Capabilities

- **Structured `.ixf` & `IxPy` Parsing**: Parses hierarchical `.ixf` blocks alongside embedded or sidecar `IxPy` field-management scripts.
- **Cross-Reference Linting**: Validates well and group references across `.ixf` blocks and `IxPy` scripts (`M9201`–`M9206`).
- **Direct DAE Lowering & Modelica Projection**: Lowers reservoir and field-management constraints into `DAEBuilder` and projects models to Modelica 3.x.

---

## Pre-Flight Diagnostics

<LintRules lang="intersect" />

---

## CLI Usage

```bash
msx intersect inspect field_model.ixf
msx intersect lint field_model.ixf
msx intersect solve field_model.ixf
```

---

## Benchmarks

<LanguageBenchmarks lang="intersect" />
