---
title: "LIN Description File (.ldf)"
description: "@modelscript/lin-ldf provides lossless tokenization, structured parsing, and UnifiedWorkspace indexing for LIN Description Files (.ldf)."
---

# LIN Description File (`.ldf`)

`@modelscript/lin-ldf` (`languages/lin-ldf`) provides lossless tokenization and structured parsing for **LIN Description Files** (`.ldf`), tracking exact character byte offsets for `Nodes`, `Signals`, `Frames`, `Signal_encoding_types`, and `Signal_representation`.

---

## Supported Extensions & Standards

| Extension | Format               | Description                                              |
| :-------- | :------------------- | :------------------------------------------------------- |
| `.ldf`    | LIN Description File | LIN bus nodes, frames, signals, and encoding definitions |

---

## Key Capabilities

- Lossless tokenization and structured parsing with exact byte-offset tracking.
- Emits `LinNode`, `LinFrame`, and `LinSignal` symbols with physical/raw range bounds and correspondence metadata into `UnifiedWorkspace`.

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="lin-ldf" />
