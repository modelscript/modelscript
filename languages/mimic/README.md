# `@modelscript/mimic`

Historical & technical language support for **MIMIC / MIDAS** (1963–1965, Wright-Patterson Air Force Base, Dayton, Ohio) inside ModelScript.

## Historical Background

Developed by Harry E. Petersen, Frederick J. Sansom, and colleagues at the Analog Computation Division of the Systems Engineering Group (Wright-Patterson AFB) for the IBM 7090/7094:

- **MIDAS (Modified Integration Digital Analog Simulator, 1963):** Block-oriented digital analog-computer simulator replacing analog patchboards with punched-card operational blocks (`INT`, `ADD`, `SUB`, `MPY`, `DIV`, `NEG`, `FNC`), automatic topological sorting, and variable-step predictor-corrector integration.
- **MIMIC (1965):** Successor to MIDAS that unified analog functional cards (`CON`, `PAR`, `INT`, `FNC`, `FIN`, `HDR`, `OUT`, `END`) with free-form algebraic FORTRAN-like expressions (`XDD = (-C * V - K * X) / M`, `V = INT(XDD, V0)`), laying the direct foundation for CSSL-67, IBM CSMP/360, and ACSL.

## Capabilities

- **DSL Grammar (`src/language.ts`):** Declarative `@modelscript/dsl` grammar targeting `.mim`, `.mimic`, and `.midas` files for WebAssembly GLR parser generation.
- **Parser (`src/parser/index.ts`):** Cleanroom parser supporting `*` card comments, `CON`/`PAR` declarations, `FIN`/`HDR`/`OUT`/`END` control cards, MIDAS block-opcode cards, and MIMIC algebraic expressions.
- **Static Linting (`src/lints/index.ts`):** Diagnostic checks (`MIMIC1001`–`MIMIC4002`) for syntax errors, duplicate or undefined symbols, block arity validation, termination limits, and missing `END` cards.
- **Direct DAE Lowering (`src/dae/index.ts`):** Lowers `CON`/`PAR` parameters, algebraic block/expression equations, and `INT(deriv, ic)` differential equations (`der(state) = deriv`) directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`):** Workspace indexing with content sniffing, diagnostics, document symbols, hover documentation, and completions.
