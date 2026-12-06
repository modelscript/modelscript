---
title: "PhysiCell / MultiCellDS Multicellular Simulation (.physicell.xml, .multicellds.xml)"
description: "@modelscript/physicell provides WASM GLR XML parsing, spatial domain and microenvironment rate linting, direct DAEBuilder diffusion/decay and cell population ODE lowering, and LSP services for PhysiCell."
---

# PhysiCell / MultiCellDS Multicellular Simulation (`.physicell.xml`, `.multicellds.xml`)

`@modelscript/physicell` (`languages/physicell`) provides native WebAssembly GLR XML parsing, workspace symbol indexing, microenvironment, domain, and time-step validation (`lintPhysicell`, codes `M9701`–`M9708`), direct `DAEBuilder` substrate diffusion/decay and cell population ODE lowering (`lowerPhysicellToDae`), and Language Server Protocol (LSP) services for **PhysiCell / MultiCellDS** multicellular agent-based tissue simulations.

---

## Supported Extensions & Standards

| Extension          | Format             | Description                                                                                                       |
| :----------------- | :----------------- | :---------------------------------------------------------------------------------------------------------------- |
| `.physicell.xml`   | PhysiCell Settings | XML `<PhysiCell_settings>` defining `<domain>`, `<overall>`, `<microenvironment_setup>`, and `<cell_definitions>` |
| `.multicellds.xml` | MultiCellDS XML    | MultiCellDS multicellular snapshot and microenvironment configuration XML                                         |
| `.xml`             | PhysiCell XML      | Standard XML document declaring `<PhysiCell_settings>` or `<MultiCellDS>`                                         |

---

## Key Capabilities

### 1. Spatial Domain, Microenvironment & Cell Phenotype Parsing

- Parses 2D/3D spatial simulation domains (`x_min`, `x_max`, `dx`, `dy`, `dz`), multiscale time steps (`dt_diffusion`, `dt_mechanics`, `dt_phenotype`), microenvironment substrates (diffusion coefficients $D_s$, decay rates $\lambda_s$, initial/Dirichlet boundary conditions), and cell definitions (initial populations, birth/cycle transition rates, apoptosis/necrosis death rates, motility, and secretion/uptake fluxes).
- Verifies strict domain bound ordering (`min < max`), positive multiscale time steps, non-negative diffusion/decay/birth/death rates, unique substrate identifiers, and secretion/uptake substrate references.

### 2. Microenvironment Diffusion & Cell Population Lowering (`DAEBuilder`)

`lowerPhysicellToDae` lowers lumped spatial microenvironment substrate balances and cell-population birth-death dynamics directly into `@modelscript/runtime`'s zero-GC `DAEBuilder` arena:

$$\frac{d C_s}{dt} = -\lambda_s C_s + \frac{D_s}{\Delta x^2}\left(C_{\text{BC},s} - C_s\right) + \sum_{c} N_c \left(r_{\text{sec},c,s} - r_{\text{upt},c,s} C_s\right)$$

$$\frac{d N_c}{dt} = \left(r_{\text{birth},c} - r_{\text{death},c}\right) N_c$$

| Symbol                                   | Meaning                                                     | Units / Domain                                                    |
| :--------------------------------------- | :---------------------------------------------------------- | :---------------------------------------------------------------- |
| $C_s, C_{\text{BC},s}$                   | Concentration and Dirichlet boundary value of substrate $s$ | $\text{mmHg}$ or concentration ($\ge 0$)                          |
| $D_s, \lambda_s$                         | Substrate diffusion coefficient and decay rate              | $\mu\text{m}^2/\text{min}$ ($\ge 0$), $\text{min}^{-1}$ ($\ge 0$) |
| $\Delta x$                               | Spatial voxel grid spacing (`dx`)                           | $\mu\text{m}$ ($> 0$)                                             |
| $N_c$                                    | Cell count for cell definition $c$                          | Cells ($\ge 0$)                                                   |
| $r_{\text{birth},c}, r_{\text{death},c}$ | Cell cycle proliferation and total death rates              | $\text{min}^{-1}$ ($\ge 0$)                                       |

---

## Pre-Flight Diagnostics

The PhysiCell analyzer checks `<PhysiCell_settings>` / `<MultiCellDS>` root presence, spatial domain bounds, positive `dt_*` steps, non-negative diffusion/decay/cell rates, and substrate reference closure:

<LintRules lang="physicell" />

---

## CLI Usage

```bash
# Validate PhysiCell domain bounds, time steps, and microenvironment parameters
msx lint TumorMicroenv.physicell.xml --language physicell

# Parse PhysiCell XML using the native WASM GLR parser
msx parse TumorMicroenv.physicell.xml --language physicell

# Lower substrate diffusion/decay and cell population ODEs to DAEBuilder
msx domain physicell to-dae TumorMicroenv.physicell.xml
```

---

## Programmatic TypeScript SDK

```typescript
import { lintPhysicell, lowerPhysicellToDae, parsePhysicell } from "@modelscript/physicell";

const doc = parsePhysicell(physicellXml, "TumorMicroenv.physicell.xml");
const diagnostics = lintPhysicell(doc);
const dae = lowerPhysicellToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="physicell" />
