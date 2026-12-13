---
title: "KBL Wire Harness (.kbl)"
description: "@modelscript/kbl provides lossless XML CST parsing and UnifiedWorkspace indexing for VDA 4964 KBL wire harness files."
---

# KBL Wire Harness (`.kbl`)

`@modelscript/kbl` (`languages/kbl`) parses **KBL (Kabelbaumliste / VDA 4964)** XML harness files using `@modelscript/dsl/xml` (`parseXmlWithWasmParser`), preserving exact XML CST node byte spans.

---

## Supported Extensions & Standards

| Extension | Format         | Description                                            |
| :-------- | :------------- | :----------------------------------------------------- |
| `.kbl`    | KBL (VDA 4964) | Automotive wire harness connectors, splices, and wires |

---

## Key Capabilities

- Lossless XML CST parsing with exact byte-span preservation.
- Normalizes wire gauges, lengths, 85 °C copper ampacity, ASIL safety levels, and splice shared resources.
- Emits `Harness`, `ConnectorOccurrence`, `Splice`, `Cavity`, and `WireOccurrence` symbols into `UnifiedWorkspace`.

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="kbl" />
