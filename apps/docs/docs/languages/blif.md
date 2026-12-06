---
title: "Berkeley BLIF (.blif)"
description: "Berkeley Logic Interchange Format gate-level netlists & FSMs"
---

# Berkeley BLIF (`.blif`)

**Package:** `@modelscript/blif` · **Maturity:** `Pre-Alpha` · **Extensions:** `.blif`

Berkeley Logic Interchange Format gate-level netlists & FSMs.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/blif`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="blif" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="blif" />
