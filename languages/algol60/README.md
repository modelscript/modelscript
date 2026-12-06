# `@modelscript/algol60`

ModelScript language package for **ALGOL 60** (_Algorithmic Language 1960_, IFIP / Peter Naur _et al._, 1960; _Revised Report_, 1963).

## Historical & Technical Overview

ALGOL 60 introduced lexical block structure (`begin ... end`), formal grammar notation (Backus-Naur Form, BNF), recursive procedures with call-by-name and call-by-value (`value`) parameter passing, `for ... := ... step ... until ... do` iteration, conditional expressions and statements (`if ... then ... else`), and structured scalar/array declarations (`real`, `integer`, `Boolean`, `array`). Throughout the 1960s, ALGOL 60 served as the publication standard for numerical analysis algorithms (_Communications of the ACM_ Algorithms and Wilkinson & Reinsch's _Handbook for Automatic Computation_).

## Package Architecture

- **DSL Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification compiled to a WebAssembly GLR parser (`buildParser`).
- **Cleanroom Parser (`src/parser/index.ts`)**: Recursive-descent ALGOL 60 parser supporting `comment ... ;`, `begin ... end` blocks, `real`/`integer`/`Boolean`/`array` declarations, `procedure` headers with `value` and type specifications, `for ... step ... until ... do` loops, `if ... then ... else`, and arithmetic/Boolean expressions.
- **Static Linter (`src/lints/index.ts`)**: Diagnostics (`ALG601001`–`ALG604002`) for syntax/unbalanced blocks, duplicate/undefined symbols, procedure parameter specification consistency, and unused variables.
- **DAE Lowering (`src/dae/index.ts`)**: Lowers scalar `real`/`integer`/`Boolean` declarations, parameters, Euler step patterns (`der(y) = dy`), and numeric assignments directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **Workspace Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: File extension and content-sniffing indexing for `.alg`, `.a60`, and `.algol`, plus diagnostics, document symbols, hover documentation, and completions.
