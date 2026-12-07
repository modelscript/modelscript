---
title: "Zemax ZMX-Compatible Optical Design (.zmx)"
description: "Sequential optical prescription, paraxial ray tracing & lens data"
---

# Zemax ZMX-Compatible Optical Design (`.zmx`)

**Package:** `@modelscript/zemax` · **Maturity:** `Pre-Alpha` · **Extensions:** `.zmx`

Sequential optical prescription, paraxial ray tracing & lens data.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/zemax`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="zemax" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="zemax" />
