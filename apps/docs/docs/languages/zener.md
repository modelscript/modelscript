---
title: "Zener Code-First Hardware Design (.zen)"
description: "The @modelscript/zener package provides native parsing, sandboxed Starlark elaboration, PCB compilation, static diagnostics, and linear-memory DAE lowering for Diode Zener (.zen) electronic hardware designs."
---

# Zener Code-First Hardware Design (`.zen`)

The `@modelscript/zener` package (`languages/zener`) provides native support for **Diode Zener** (`.zen`) Starlark code-first electronic hardware and PCB design files. It parses indentation-aware Starlark modules, elaborates hierarchical component instantiations and signal nets inside a budgeted sandbox, compiles netlists to PCB layouts, and lowers passive and rail topologies directly into linear-memory `DAEBuilder` circuit equations.

---

## Supported File Formats

| Extension | Format       | Description                                                                                                         |
| :-------- | :----------- | :------------------------------------------------------------------------------------------------------------------ |
| `.zen`    | Zener Source | Starlark-based hardware modules with `load()`, `def`, `for`, `if`, component calls, `Net()` bindings, and `check()` |

---

## Capabilities

- **Native Indentation-Aware Parser (`parseZener`)**: Parses `.zen` Starlark statements (`load()`, `def`, `for`, `if/elif/else`), list comprehensions, dicts, tuples, and keyword-argument component instantiations using the WASM GLR tokenizer.
- **Budgeted Starlark Elaboration (`evaluateZener`)**: Evaluates hierarchical module graphs, physical component values, and inline `check()` design assertions inside a deterministic execution budget (`Z3001`–`Z4003`).
- **Linear-Memory DAE Lowering (`lowerZenerToDAE`)**: Lowers elaborated passive circuits and power rails directly into `DAEBuilder` Modified Nodal Analysis (MNA) equations.
- **PCB Netlist Compilation (`compileZenerToPcb`)**: Compiles elaborated `.zen` modules into PCB board/netlist representations with footprint and connectivity verification.
- **Static Diagnostics (`lintZener`)**: Validates syntax (`Z1001`), unresolved loads (`Z2001`), duplicate components (`Z2002`), sandbox/eval errors (`Z3001`–`Z3002`), failed `check()` assertions (`Z4001`), dangling nets (`Z4002`), and physical values (`Z4003`).
- **Workspace Indexing (`indexZenerFile`)**: Indexes `.zen` modules, functions, nets, and component symbols into ModelScript's unified `WorkspaceIndex`.

---

## Programmatic TypeScript API

```typescript
import { compileZenerToPcb, evaluateZener, lintZener, lowerZenerToDAE, parseZener } from "@modelscript/zener";

const zenAst = parseZener(sourceText);
const diagnostics = lintZener(sourceText);
const elaborated = evaluateZener(sourceText);
const daeResult = lowerZenerToDAE(sourceText);
const pcbResult = compileZenerToPcb(sourceText);
```

---

## Diagnostic & Lint Rules

<LintRules lang="zener" />

## Verification, Maturity & Benchmarks

<LanguageBenchmarks lang="zener" />
