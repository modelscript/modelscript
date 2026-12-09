---
title: "Polyglot Language Ecosystem"
description: "ModelScript's polyglot ecosystem unifies {{metrics.languages}} engineering, scientific, and clinical formats on one WebAssembly GLR parser, SymbolIndex, and TGG sync engine."
---

# Polyglot Language Ecosystem

ModelScript is not a single-language compiler—it is a **polyglot systems engineering framework**. All **{{metrics.languages}} documented engineering, scientific, and clinical formats** share the same WebAssembly GLR parser compiler (`@modelscript/dsl`), the same `SymbolIndex` and `WorkspaceIndex` architecture, and the same Triple Graph Grammar (TGG) synchronization engine.

---

## Language Maturity Tiers

Every language package under `languages/<slug>/` declares an explicit maturity tier in `package.json#modelscript.tier`, continuously audited in CI by `scripts/lint/lint-package-manifests.ts` and `scripts/lint/audit-language-maturity.ts` (**{{metrics.betaLanguages}} Beta**, **{{metrics.alphaLanguages}} Alpha**, **{{metrics.preAlphaLanguages}} Pre-Alpha** across **{{metrics.languages}} documented formats**):

| Tier          |    Badge    | Criteria & Guarantees                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| :------------ | :---------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Beta**      |   `Beta`    | Production-ready (**{{metrics.betaLanguages}} visible documented formats**) requiring external conformance certification (`modelscript.betaCertified: true`), $\ge 100$ test files, $\ge 500$ test cases, Ahead-of-Time WASM GLR parser, static domain linter, and `DAEBuilder` / solver lowering.                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Alpha**     |   `Alpha`   | Domain-complete (**{{metrics.alphaLanguages}} documented formats**: Modelica-compatible, SysML v2-compatible, KiCad, OWL 2, Verilog-compatible, PSS/E-compatible, PSCAD-compatible, C, Fortran, AMPL-compatible, OLGA-compatible, OpenSCAD, GDSII, URDF, STEP, IFC, SPICE, OpenUSD-compatible, QIF, ReqIF, CIDOC-CRM, CoNLL-U, TEI P5 / EpiDoc, and MEI XML) with native WASM GLR parser, static domain linter, `DAEBuilder` / domain solver lowering, cross-language projections, $\ge 10\text{k}$ LOC implementation depth (or curated priority coverage), and $\ge 8$–$10$ unit and integration test suites (`audit-language-maturity.ts`).                                                                            |
| **Pre-Alpha** | `Pre-Alpha` | Early-access tier (**{{metrics.preAlphaLanguages}} documented formats**, including Simulink-compatible, VHDL, SSP, OpenDSS, PowerFactory-compatible, MATPOWER, CYME-compatible, GridLAB-D, PowerWorld-compatible, PyPSA, RTDS-compatible, PLS-CADD-compatible, IEEE C37.118, IEC 60870-5-104, IEEE 1815 DNP3, OCPP, OpenADR, Optical/DWDM, 5G/6G RAN, RELAP5-compatible, EPANET, SWMM, Cantera, Adams-compatible, HEC-RAS, MODFLOW 6, LandGEM, GTFS, AUTOSAR-compatible, PLCopen-compatible, AutomationML-compatible, NIST OSCAL, CFD, FEA, and the Radiology / Oncology / Surgical CAS suite) providing native parsing, dataset conversion, Modelica-compatible export, and structural linting prior to Alpha promotion. |

---

## Explore by Domain & Maturity Tier

Search by name, file extension, maturity tier, or engineering domain, or filter by industry. See [Industries](/industries/) for domain-specific workflows and [Radiology, Oncology & Surgical CAS](/reference/radiology-and-surgery) for clinical and biomedical pipelines.

<LanguageExplorer />

## Language Capability Matrix

Filter by platform group, maturity tier (`Beta`, `Alpha`, `Pre-Alpha`), industry, or capability across all engineering languages to inspect simulation engines, linear-memory DAE lowering, and polyglot projections:

<CapabilityMatrix />

---

## Unified Polyglot Pipeline

Every language plugin implements the `LanguageDefinition` interface (`packages/dsl/src/dsl/language.ts`):

1. **Grammar DSL (`defineGrammar`)**: Compiled Ahead-of-Time into a compact `.wasm` binary parser table.
2. **Symbol Indexer (`SymbolIndexer`)**: Walks the linear-memory CST and populates `SymbolEntry` declarations into the global `WorkspaceIndex`.
3. **Salsa Queries (`queries`)**: Memoized semantic analyses (type resolution, unit inference, structural validation).
4. **Compiler Lints (`lints`)**: Real-time diagnostics surfaced identically in the CLI (`msx lint`), LSP server, and Studio.
5. **TGG Rules (`tggRules`)**: Declarative bidirectional synchronization rules linking AST nodes across languages (e.g., `SysMLv2 PartUsage` $\leftrightarrow$ `Modelica Component` $\leftrightarrow$ `STEP Product` $\leftrightarrow$ `ModelScript Struct`).

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="overview" />
