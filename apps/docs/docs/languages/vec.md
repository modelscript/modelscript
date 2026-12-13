---
title: "VEC Electric Container (.vec)"
description: "@modelscript/vec provides lossless XML CST parsing and UnifiedWorkspace indexing for VDA 4968 VEC harness files."
---

# VEC Electric Container (`.vec`)

`@modelscript/vec` (`languages/vec`) parses **VEC (Vehicle Electric Container / VDA 4968)** XML harness documents using `@modelscript/dsl/xml` (`parseXmlWithWasmParser`), preserving exact XML CST node byte spans.

---

## Supported Extensions & Standards

| Extension | Format         | Description                                                  |
| :-------- | :------------- | :----------------------------------------------------------- |
| `.vec`    | VEC (VDA 4968) | Vehicle electric container harness, housings, and wire roles |

---

## Key Capabilities

- Lossless XML CST parsing with exact byte-span preservation.
- Normalizes wire cross-sections, lengths, 85 °C copper ampacity, ASIL safety levels, and splice shared resources.
- Emits `VecContent`, `ConnectorHousingRole`, `Splice`, `Cavity`, and `WireRole` symbols into `UnifiedWorkspace`.

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="vec" />
