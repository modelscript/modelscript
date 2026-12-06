---
title: "IUPAC InChI, SMARTS & Reaction SMIRKS (.inchi, .smarts, .smirks)"
description: "@modelscript/inchi provides WASM GLR parsing, InChI layer and reaction stoichiometry linting, direct DAEBuilder elemental and charge inventory lowering, and LSP services for InChI, SMARTS, and SMIRKS."
---

# IUPAC InChI, SMARTS & Reaction SMIRKS (`.inchi`, `.smarts`, `.smirks`)

`@modelscript/inchi` (`languages/inchi`) provides a native WebAssembly GLR grammar and parser (`parseInchi`, `parseSmartsPattern`), workspace symbol indexing, chemical layer and stoichiometry linting (`lintInchi`, codes `M9601`–`M9608`), direct `DAEBuilder` elemental and formal charge lowering (`lowerInchiToDae`), and Language Server Protocol (LSP) services for **IUPAC International Chemical Identifiers (`InChI` / `InChIKey`)**, **SMARTS** substructure queries, and **Reaction SMIRKS**.

---

## Supported Extensions & Standards

| Extension | Format          | Description                                                                                       |
| :-------- | :-------------- | :------------------------------------------------------------------------------------------------ |
| `.inchi`  | IUPAC InChI     | Layered canonical chemical identifiers (`InChI=1S/...`, `InChIKey=`, `AuxInfo=`)                  |
| `.smarts` | SMARTS Queries  | Substructure matching expressions with atomic primitives, recursive patterns, and ring closures   |
| `.smirks` | Reaction SMIRKS | Atom-mapped chemical transformation rules (`reactants>>products` and `reactants>agents>products`) |

---

## Key Capabilities

### 1. Layered InChI, SMARTS & Reaction SMIRKS Parsing

- Parses standard (`InChI=1S/`) and non-standard (`InChI=1/`) strings across formula, connectivity (`/c`), hydrogen (`/h`), formal charge (`/q`), protonation (`/p`), stereochemistry (`/b`, `/t`, `/m`, `/s`), and isotopic (`/i`) layers, associating trailing `InChIKey=` and `AuxInfo=` records.
- Parses SMARTS query patterns and Reaction SMIRKS (`A>>B` and `A>M>B`), checking delimiter balance, ring-closure pairing, and elemental/charge conservation across reaction transforms.

### 2. Elemental Stoichiometry & Unsaturation Lowering (`DAEBuilder`)

`lowerInchiToDae` lowers per-species elemental atom counts ($N_C, N_H, N_N, N_O, N_S, N_P, N_{\text{hal}}$), formal charge $q$, molecular weight $M_w$, and degree of unsaturation (IHD / RDB) into `@modelscript/runtime`'s structurally square `DAEBuilder`:

$$\text{DoU} = N_C - \frac{N_H + N_{\text{hal}}}{2} + \frac{N_N + N_P}{2} + 1$$

For reaction SMIRKS entries, `lowerInchiToDae` verifies elemental and charge conservation residuals $\Delta n_E = \sum_p n_{E,p} - \sum_r n_{E,r}$ and $\Delta q = \sum_p q_p - \sum_r q_r$:

| Symbol                          | Meaning                                                        | Units / Domain                                           |
| :------------------------------ | :------------------------------------------------------------- | :------------------------------------------------------- |
| $N_C, N_H, N_N, N_{\text{hal}}$ | Carbon, hydrogen, nitrogen/phosphorus, and halogen atom counts | Non-negative integers ($\mathbb{Z}_{\ge 0}$)             |
| $\text{DoU}$                    | Degree of unsaturation (rings + $\pi$ bonds)                   | Dimensionless                                            |
| $M_w, q$                        | Exact/average molecular weight and formal net charge           | $\text{g}/\text{mol}$, elementary charges ($\mathbb{Z}$) |

### 3. Cheminformatics & Ontology Linkage

- Integrates with [`@modelscript/smiles`](./smiles.md), [`@modelscript/thermoml`](./thermoml.md), and `@modelscript/ontology` (`CHEBI.inchi_key`) for semantic compound verification across chemical and metabolic models.

---

## Pre-Flight Diagnostics

The InChI analyzer validates InChI version prefixes, mandatory formula layers, recognized layer prefixes, SMARTS/SMIRKS delimiter and ring-closure balance, and reaction atom/charge conservation:

<LintRules lang="inchi" />

---

## CLI Usage

```bash
# Validate InChI layers, SMARTS syntax, and Reaction SMIRKS atom balance
msx lint AmideCoupling.inchi

# Parse InChI, SMARTS, and SMIRKS entries using the WASM GLR parser
msx parse AmideCoupling.inchi

# Lower elemental inventories and reaction residuals to DAEBuilder
msx domain inchi to-dae AmideCoupling.inchi
```

---

## Programmatic TypeScript SDK

```typescript
import { lintInchi, lowerInchiToDae, parseInchi } from "@modelscript/inchi";

const doc = parseInchi(inchiText, "AmideCoupling.inchi");
const diagnostics = lintInchi(doc);
const dae = lowerInchiToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="inchi" />
