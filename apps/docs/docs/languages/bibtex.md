---
title: "BibTeX / BibLaTeX (.bib)"
description: "Bibliographic citation database linting & CSL-JSON projection"
---

# BibTeX / BibLaTeX (`.bib`)

**Package:** `@modelscript/bibtex` · **Maturity:** `Pre-Alpha` · **Extensions:** `.bib`

Bibliographic citation database linting & CSL-JSON projection.

---

## Capabilities

- **Native WASM GLR Parser (`@modelscript/bibtex`)**: Zero-GC linear-memory CST parsing and workspace symbol indexing.
- **Static Pre-Flight Linter**: Domain-specific syntax, structural, and semantic validation integrated with the ModelScript CLI and LSP.
- **Language Server Protocol (LSP)**: Document symbols, diagnostics, hover information, and completions in the ModelScript IDE.

---

## Diagnostic Rules

<LintRules lang="bibtex" />

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="bibtex" />
