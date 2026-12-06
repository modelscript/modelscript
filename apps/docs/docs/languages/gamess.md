---
title: "GAMESS-US (.inp)"
description: "Ab-initio quantum chemistry deck parsing & molecular geometry"
---

# GAMESS-US (`.inp`)

**Package:** `@modelscript/gamess` · **Maturity:** `Pre-Alpha` · **Extensions:** `.inp`

Ab-initio quantum chemistry deck parsing & molecular geometry.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/gamess`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="gamess" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="gamess" />
