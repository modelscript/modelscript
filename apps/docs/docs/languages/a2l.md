---
title: "ASAM MCD-2 MC / ASAP2 (.a2l)"
description: "@modelscript/a2l provides lossless tokenization, block parsing, and UnifiedWorkspace indexing for ASAM MCD-2 MC (A2L) ECU calibration files."
---

# ASAM MCD-2 MC / ASAP2 (`.a2l`)

`@modelscript/a2l` (`languages/a2l`) provides lossless tokenization and structured block parsing for **ASAM MCD-2 MC / ASAP2** (`.a2l`) ECU calibration files, tracking exact character byte offsets for `MEASUREMENT`, `CHARACTERISTIC`, `RECORD_LAYOUT`, and `COMPU_METHOD` blocks.

---

## Supported Extensions & Standards

| Extension | Format        | Description                                                               |
| :-------- | :------------ | :------------------------------------------------------------------------ |
| `.a2l`    | ASAM MCD-2 MC | ECU calibration measurements, characteristics, layouts, and compu methods |

---

## Key Capabilities

- Lossless tokenization and block parsing with exact byte-offset tracking.
- Emits `Measurement` and `Characteristic` symbols with datatype, signedness, physical range, ECU address, unit, and `SYMBOL_LINK` correspondence metadata into `UnifiedWorkspace`.

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="a2l" />
