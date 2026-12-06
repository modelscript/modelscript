# `@modelscript/ascend`

ModelScript language package for **ASCEND** (_Advanced System for Computations in ENgineering Design_), developed at Carnegie Mellon University (CMU) starting in the 1980s by Arthur W. Westerberg, Peter Piela, Benjamin Allan, and collaborators.

## Historical & Technical Overview

ASCEND pioneered object-oriented, equation-based declarative modeling for chemical engineering, thermodynamics, and process systems design. Core features supported by this package include:

- **Declarative `MODEL` and `ATOM` definitions** with single inheritance (`REFINES`), typed composition (`IS_A`, `WILL_BE`), and structural equivalence (`ALIASES`).
- **Algebraic and differential equations** (`lhs = rhs;`, inequality relations `<=`, `>=`, optional labels, and time derivatives `der(x)`).
- **Procedural `METHODS` blocks** (`METHOD specify;`, `METHOD values;`) separating solution strategy (`FIX`, `FREE`, `:=` assignments, `RUN`, `SOLVE`) from the underlying model equations.
- **Library imports & comments** via `REQUIRE "library.a4l";` and Pascal-style `(* ... *)` comments.

## Package Modules

- `src/types.ts` — Domain IR interfaces (`AscendProgram`, `AscendModel`, `AscendDeclaration`, `AscendEquation`, `AscendMethod`, `AscendExpr`, `AscendSpan`).
- `src/errors.ts` — Canonical error & warning codes (`AscendErrorCode`, `ASC1001`–`ASC4001`).
- `src/parser/index.ts` — Cleanroom ASCEND parser (`parseAscend`).
- `src/indexing.ts` — `UnifiedWorkspace` indexer & content sniffer (`ascendIndexing`).
- `src/language.ts` — `@modelscript/dsl` WASM GLR language grammar (`ascendLanguage`).
- `src/lints/index.ts` — Semantic and structural lint checks (`lintAscend`).
- `src/dae/index.ts` — Direct lowering into `@modelscript/runtime`'s `DAEBuilder` (`lowerAscendToDae`).
- `src/lsp.ts` — LSP validation, document symbols, hover, and completions.
