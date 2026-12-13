---
title: "WireViz Harness YAML (.wireviz.yml)"
description: "@modelscript/wireviz provides YAML AST indexing, ampacity/gauge/safety normalization, and KiCad TGG rules for WireViz harness files."
---

# WireViz Harness YAML (`.wireviz.yml`)

`@modelscript/wireviz` (`languages/wireviz`) parses **WireViz** YAML harness documents using the `yaml` CST/AST (`parseDocument` with exact token byte ranges) and provides ontology mappings and KiCad TGG rules.

---

## Supported Extensions & Standards

| Extension                 | Format       | Description                                            |
| :------------------------ | :----------- | :----------------------------------------------------- |
| `.wireviz.yml`, `.wv.yml` | WireViz YAML | Cable and wire harness definitions with KiCad TGG sync |

---

## Key Capabilities

- YAML AST indexing with exact token byte-range tracking.
- Normalizes wire gauges (`mm2` / `AWG`), lengths, 85 °C copper ampacity ratings, ASIL safety levels, and splice shared resources.
- Emits `Harness`, `Connector`, `Splice`, `Cavity`, and `Wire` symbols into `UnifiedWorkspace`.

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="wireviz" />
