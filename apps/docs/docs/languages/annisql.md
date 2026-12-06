---
title: "ANNIS Query Language (.aql)"
description: "Multilevel linguistic corpus query DSL & span evaluator"
---

# ANNIS Query Language (`.aql`)

**Package:** `@modelscript/annisql` · **Maturity:** `Pre-Alpha` · **Extensions:** `.aql`

Multilevel linguistic corpus query DSL & span evaluator.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/annisql`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="annisql" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="annisql" />
