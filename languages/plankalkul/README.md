# `@modelscript/plankalkul`

Language package for **Plankalkül** (_Plan Calculus_, 1942–1945, Konrad Zuse) in linearized notation.

## Historical & Technical Overview

Developed by German computer pioneer Konrad Zuse between 1942 and 1945 (originally written on two-dimensional notation sheets for the Z3/Z4 relay computers), **Plankalkül** is recognized as the world's first high-level imperative programming language. It introduced structured data types built from single bits (`S0`) and fixed-width bit vectors (`S1.n`), typed procedure signatures (_Rechenpläne_, `P1`, `P2`, ...), separated variable roles (`V` _Vorwerte_ inputs, `Z` _Zwischenwerte_ intermediates, `R` _Resultatwerte_ outputs), left-to-right assignment (`expr => target`), guarded conditional execution (`(cond) -> stmt`), and iterative plans (`W` / `W(n) [ ... ]`, terminated by `Fin`).

## Package Capabilities

- **DSL Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` grammar (`plankalkulLanguage`) compiled to WebAssembly GLR parse tables via `buildParser`.
- **Cleanroom Parser (`src/parser/index.ts`)**: Linearized Plankalkül parser (`parsePlankalkul`) supporting `P` plan headers, `V`/`Z`/`R` variables, `S0`/`S1.n` type annotations, `=>` assignments, `->` guarded statements, `W` iteration constructs, `#`/`;` comments, and `Fin` terminators.
- **Static Analysis & Lints (`src/lints/index.ts`)**: Diagnostic rules (`PLK1001`–`PLK4002`) covering syntax, unclosed plans (`Fin`), duplicate parameters, undefined variables, invalid bit-width annotations, read-only input `V` assignment checks, and unused/unassigned variable warnings.
- **Direct DAE Lowering (`src/dae/index.ts`)**: Lowers `V` inputs, `Z` intermediates (including Euler ODE step detection), `R` outputs, guarded conditionals (`if-else`), and `=>` equations directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **LSP & Indexing (`src/lsp.ts`, `src/indexing.ts`)**: Document symbols, hover documentation, completions, diagnostics, and `UnifiedWorkspace` indexing for `.pk`, `.plk`, and `.plankalkul` files.
