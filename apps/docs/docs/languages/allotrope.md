---
title: "Allotrope Simple Model (ASM) Analytical & Chromatography Data (.asm.json, .allotrope.json)"
description: "@modelscript/allotrope provides WASM GLR JSON parsing, ASM manifest/unit/peak linting, direct DAEBuilder instrument channel and Gaussian peak lowering, and LSP services for Allotrope ASM."
---

# Allotrope Simple Model (ASM) Analytical & Chromatography Data (`.asm.json`, `.allotrope.json`)

`@modelscript/allotrope` (`languages/allotrope`) provides a native WebAssembly GLR JSON grammar and parser (`parseAllotrope`), workspace symbol indexing, ASM manifest, unit, and chromatography peak validation (`lintAllotrope`, codes `M9601`–`M9608`), direct `DAEBuilder` instrument channel and Gaussian peak lowering (`lowerAllotropeToDae`), and Language Server Protocol (LSP) services for **Allotrope Simple Model (ASM)** analytical chemistry and bioprocess datasets.

---

## Supported Extensions & Standards

| Extension         | Format        | Description                                                                                        |
| :---------------- | :------------ | :------------------------------------------------------------------------------------------------- |
| `.asm.json`       | Allotrope ASM | Standardized Allotrope Simple Model JSON with `$asm.manifest`, aggregate documents, and data cubes |
| `.allotrope.json` | Allotrope ASM | Analytical chromatography, spectroscopy, and bioprocess measurement ASM JSON payload               |

---

## Key Capabilities

### 1. ASM Manifest, Measurement Aggregate & Data Cube Parsing

- Parses `$asm.manifest` schema URIs, `device control aggregate document` instrument metadata, `measurement aggregate document` runs, `peak list` chromatography tables (`peak retention time`, `peak area`, `peak height`, `peak width at half height`), and multidimensional `data cube` arrays.
- Validates measurement identifiers for uniqueness, checks quantity values for finiteness, verifies physical measurement units (`nm`, `mL/min`, `degC`, `min`, `mAU`, `mAU*s`, etc.), and ensures non-negative retention times and peak areas.

### 2. Instrument Channel & Gaussian Peak Lowering (`DAEBuilder`)

`lowerAllotropeToDae` lowers scalar instrument channels and chromatography peak reconstructions directly into `@modelscript/runtime`'s structurally square `DAEBuilder` arena using Gaussian peak envelopes parameterized by retention time $t_{R,k}$, peak height $H_k$, and half-height width $w_{1/2,k}$:

$$y(t) = \sum_{k=1}^{N_{\text{peaks}}} H_k \exp\!\left( -4 \ln(2) \, \frac{(t - t_{R,k})^2}{w_{1/2,k}^2} \right)$$

| Symbol      | Meaning                                                     | Units / Domain                        |
| :---------- | :---------------------------------------------------------- | :------------------------------------ |
| $y(t)$      | Reconstructed detector signal channel (e.g., UV absorbance) | $\text{mAU}$                          |
| $H_k$       | Peak height of analyte peak $k$                             | $\text{mAU}$ ($\ge 0$)                |
| $t_{R,k}$   | Peak retention time of analyte peak $k$                     | $\text{min}$ (or $\text{s}$, $\ge 0$) |
| $w_{1/2,k}$ | Peak full width at half maximum (FWHM)                      | $\text{min}$ (or $\text{s}$, $> 0$)   |

---

## Pre-Flight Diagnostics

The Allotrope analyzer validates `$asm.manifest` presence, measurement ID uniqueness, unit strings, finite numeric quantities, and non-negative peak retention times and areas:

<LintRules lang="allotrope" />

---

## CLI Usage

```bash
# Validate Allotrope ASM manifest, units, and chromatography peak values
msx lint IgG1Chromatography.asm.json --language allotrope

# Parse Allotrope ASM JSON using the native WASM GLR parser
msx parse IgG1Chromatography.asm.json --language allotrope

# Lower ASM measurement channels and Gaussian peaks to DAEBuilder
msx domain allotrope to-dae IgG1Chromatography.asm.json
```

---

## Programmatic TypeScript SDK

```typescript
import { lintAllotrope, lowerAllotropeToDae, parseAllotrope } from "@modelscript/allotrope";

const doc = parseAllotrope(asmJson, "IgG1Chromatography.asm.json");
const diagnostics = lintAllotrope(doc);
const dae = lowerAllotropeToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="allotrope" />
