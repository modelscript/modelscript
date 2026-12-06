---
title: "COBRA JSON & Escher Metabolic Reconstructions (.cobra.json, .escher.json)"
description: "@modelscript/cobra provides WASM GLR JSON parsing, stoichiometric and flux-bound linting, direct DAEBuilder ODE lowering, and integration with FBA, pFBA, MOMA, OptKnock, and dFBA solvers."
---

# COBRA JSON & Escher Metabolic Reconstructions (`.cobra.json`, `.escher.json`)

`@modelscript/cobra` (`languages/cobra`) provides a native WebAssembly GLR JSON grammar and parser (`parseCobra`), workspace symbol indexing, metabolic reconstruction linting (`lintCobra`, codes `M9701`–`M9708`), direct `DAEBuilder` stoichiometric ODE lowering (`lowerCobraToDae`), and Language Server Protocol (LSP) services for **COBRApy JSON** genome-scale metabolic models (GEMs) and **Escher** pathway maps.

---

## Supported Extensions & Standards

| Extension      | Format              | Description                                                                                         |
| :------------- | :------------------ | :-------------------------------------------------------------------------------------------------- |
| `.cobra.json`  | COBRApy GEM JSON    | Genome-scale metabolic model encoding `metabolites`, `reactions`, `genes`, `compartments`, and GPRs |
| `.escher.json` | Escher Pathway JSON | Biochemical pathway layout and reaction/metabolite network topology JSON                            |
| `.cobra`       | COBRA Model File    | COBRA metabolic reconstruction JSON file                                                            |

---

## Key Capabilities

### 1. Genome-Scale Metabolic Reconstruction & GPR Validation

- Parses COBRA JSON `compartments`, formula/charge-annotated `metabolites`, bounded `reactions` (`lower_bound`, `upper_bound`, `objective_coefficient`, `gene_reaction_rule`), and `genes` with source ranges.
- Validates metabolite cross-references inside reaction stoichiometry, inverted flux bounds ($l_r > u_r$), missing objective coefficients, undeclared compartments, undefined gene-reaction rule (GPR) references, and duplicate identifiers.

### 2. Stoichiometric Mass-Balance Lowering (`DAEBuilder`) & Constraint Solvers

`lowerCobraToDae` lowers metabolite concentrations $[M_i]$, reaction flux variables $v_r \in [l_r, u_r]$, the linear biomass/product objective $Z_{\text{obj}}$, and the stoichiometric differential system directly into `@modelscript/runtime`'s `DAEBuilder` arena:

$$\frac{d[M_i]}{dt} = \sum_{r=1}^{R} S_{ir} \, v_r, \qquad Z_{\text{obj}} = \sum_{r=1}^{R} c_r \, v_r, \qquad l_r \le v_r \le u_r$$

| Symbol                | Meaning                                                        | Units / Domain                                            |
| :-------------------- | :------------------------------------------------------------- | :-------------------------------------------------------- |
| $[M_i]$               | Concentration of intracellular or extracellular metabolite $i$ | $\text{mmol}/\text{gDW}$ (or $\text{mM}$, $\ge 0$)        |
| $S_{ir}$              | Stoichiometric coefficient of metabolite $i$ in reaction $r$   | Dimensionless ($\mathbb{R}$)                              |
| $v_r, l_r, u_r$       | Flux and lower/upper capacity bounds for reaction $r$          | $\text{mmol}/(\text{gDW}\cdot\text{h})$                   |
| $c_r, Z_{\text{obj}}$ | Objective coefficient and total metabolic objective flux       | $\text{h}^{-1}$ / $\text{mmol}/(\text{gDW}\cdot\text{h})$ |

Pairs directly with `@modelscript/simulate` constraint-based metabolic solvers (`solveFluxBalanceAnalysis`, `solveParsimoniousFba`, `solveMoma`, `solveOptKnock`, `runDynamicFba`) and `@modelscript/diagram`'s `buildMetabolicFluxDiagram` SVG renderer.

---

## Pre-Flight Diagnostics

The COBRA analyzer validates JSON syntax, metabolite and compartment references, flux-bound feasibility, objective definitions, and gene-reaction rule integrity:

<LintRules lang="cobra" />

---

## CLI Usage

```bash
# Validate COBRA JSON stoichiometry, flux bounds, and gene-reaction rules
msx lint GlycolysisCore.cobra.json --language cobra

# Parse COBRA or Escher JSON into linear-memory CST
msx parse GlycolysisCore.cobra.json --language cobra

# Run fed-batch dynamic Flux Balance Analysis (dFBA) via biochem CLI
msx biochem dfba dfba-config.json --t-end 12 --dt 0.25

# Lower COBRA stoichiometric ODEs d[M]/dt = S*v to DAEBuilder
msx domain cobra to-dae GlycolysisCore.cobra.json
```

---

## Programmatic TypeScript SDK

```typescript
import { lintCobra, lowerCobraToDae, parseCobra } from "@modelscript/cobra";

const doc = parseCobra(cobraJson, "GlycolysisCore.cobra.json");
const diagnostics = lintCobra(doc);
const dae = lowerCobraToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="cobra" />
