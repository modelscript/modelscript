---
title: "Kappa Rule-Based Site-Graph Modeling (.ka)"
description: "@modelscript/kappa provides WASM GLR parsing, site-graph bond and agent linting, automated reachable-species network expansion into mass-action ODEs in DAEBuilder, and LSP services for Kappa."
---

# Kappa Rule-Based Site-Graph Modeling (`.ka`)

`@modelscript/kappa` (`languages/kappa`) provides a native WebAssembly GLR grammar and parser (`parseKappa`, `parseKappaMixture`), workspace symbol indexing, site-graph and bond-index linting (`lintKappa`, codes `M9521`–`M9528`), automated reaction-network expansion and `DAEBuilder` mass-action ODE lowering (`lowerKappaToDae`), and Language Server Protocol (LSP) services for **Kappa** rule-based biochemical modeling.

---

## Supported Extensions & Standards

| Extension | Format      | Description                                                                                         |
| :-------- | :---------- | :-------------------------------------------------------------------------------------------------- |
| `.ka`     | Kappa Model | Rule-based site-graph language (`%agent:`, `%init:`, `%var:`, `%obs:`, `%plot:`, and rewrite rules) |

---

## Key Capabilities

### 1. Site-Graph Declarations & Bond-Index Linting

- Parses `%agent:` site and internal-state signatures (`R(l, Y{u p})`), `%var:` rate parameters, `%init:` seed mixtures, `%obs:` / `%plot:` pattern observables, and unidirectional (`->`) or reversible (`<->`) rewrite rules.
- Verifies that every agent, binding site, and internal state matches `%agent:` declarations, rejects negative rate constants or initial copy counts, and checks that every explicit bond index (`[1]`, `[2]`, ...) connects exactly two sites.

### 2. Combinatorial Network Expansion & Mass-Action Lowering (`DAEBuilder`)

`lowerKappaToDae` expands seed mixtures across Kappa site-graph rewrite rules into reachable molecular species $\mathcal{S} = \{S_1, \dots, S_N\}$, elementary reactions, algebraic `%obs:` observables $O_q(t)$, and mass-action ODEs directly in `@modelscript/runtime`'s `DAEBuilder`:

$$\frac{d x_i}{dt} = \sum_{r=1}^{R} \nu_{ir} \, k_r \prod_{j=1}^{N} x_j^{\nu_{jr}^-}, \qquad O_q(t) = \sum_{i=1}^{N} w_{qi} \, x_i(t)$$

| Symbol                 | Meaning                                                            | Units / Domain                                                         |
| :--------------------- | :----------------------------------------------------------------- | :--------------------------------------------------------------------- |
| $x_i$                  | Copy number or concentration of reachable site-graph species $S_i$ | Molecules or $\text{mol}/\text{L}$ ($\ge 0$)                           |
| $k_r$                  | Elementary reaction rate constant                                  | Order-dependent ($\text{s}^{-1}$, $\text{molecule}^{-1}\text{s}^{-1}$) |
| $\nu_{ir}, \nu_{jr}^-$ | Net and reactant stoichiometric coefficients in reaction $r$       | Integers ($\mathbb{Z}$, $\mathbb{Z}_{\ge 0}$)                          |
| $w_{qi}, O_q(t)$       | Subgraph embedding multiplicity and observable pattern value       | $\mathbb{Z}_{\ge 0}$, molecules or concentration                       |

Complements [BioNetGen (BNGL)](./bngl.md) and [SBML](./sbml.md) for combinatorial signaling networks.

---

## Pre-Flight Diagnostics

The Kappa analyzer checks declared agents, sites, internal states, rate positivity, initial conditions, and dangling site-graph bond indices:

<LintRules lang="kappa" />

---

## CLI Usage

```bash
# Validate Kappa agent signatures, internal states, and bond indices
msx lint ReceptorSignaling.ka

# Parse Kappa .ka rules and directives into linear-memory CST
msx parse ReceptorSignaling.ka

# Expand reachable species and lower mass-action ODEs to DAEBuilder
msx domain kappa to-dae ReceptorSignaling.ka
```

---

## Programmatic TypeScript SDK

```typescript
import { lintKappa, lowerKappaToDae, parseKappa } from "@modelscript/kappa";

const doc = parseKappa(kappaText, "ReceptorSignaling.ka");
const diagnostics = lintKappa(doc);
const dae = lowerKappaToDae(doc);
```

---

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="kappa" />
