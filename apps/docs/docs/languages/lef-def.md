---
title: "Cadence LEF / DEF (.lef)"
description: "IC physical design library exchange & routed netlist layout"
---

# Cadence LEF / DEF (`.lef`)

**Package:** `@modelscript/lef-def` · **Maturity:** `Pre-Alpha` · **Extensions:** `.lef`

IC physical design library exchange & routed netlist layout.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/lef-def`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="lef-def" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="lef-def" />
