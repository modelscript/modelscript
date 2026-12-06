# `@modelscript/omola`

Support for **OMOLA** (Object-Oriented Modeling Language), developed in 1989 by Sven Erik Mattsson and Mats Andersson at the Department of Automatic Control, Lund Institute of Technology (Lund University, Sweden).

## Historical Context

OMOLA was a landmark object-oriented, equation-based modeling language for continuous-time and discrete-event dynamical systems and served as a direct intellectual predecessor to **Modelica** (initiated in 1996). Key innovations pioneered in OMOLA include:

- **Class hierarchy and single inheritance (`ISA`)** for modular physical submodels and component interfaces (`TERMINAL`, `CLASS`).
- **Acausal equation sections (`EQUATION`)** with first-class time-derivative prime notation (`x' = ...`).
- **Explicit parameter and variable declarations (`PARAMETER`, `VARIABLE`)** separating structural parameters from continuous/discrete states.
- **Hybrid discrete-event modeling (`EVENT`, `AT`)** alongside continuous DAE equations.
- **`%` line comments** and `END <ClassName>;` block termination.

## Package Capabilities

- **DSL Grammar (`src/language.ts`)**: Formal `@modelscript/dsl` specification for `.om` and `.omola` sources compiling to WebAssembly GLR parse tables.
- **Cleanroom Parser (`src/parser/index.ts`)**: Full AST extraction with source spans, `%` comments, `ISA` inheritance, `PARAMETER` / `VARIABLE` / `TERMINAL` declarations, `EQUATION` blocks with prime derivatives (`x'`), and `EVENT` / `AT` clauses.
- **Static Analysis (`src/lints/index.ts`)**: Domain diagnostics (`OML1001`–`OML4002`) checking syntax, mismatched `END` names, duplicate/undefined symbols, differentiated parameters, and unused declarations.
- **DAE Lowering (`src/dae/index.ts`)**: Direct lowering into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena (`addVariable`, `addDer`, `addBinaryExpr`, `addEquation`).
- **Workspace Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: Content sniffing, symbol indexing, validation diagnostics, document symbols, hover tooltips, and completions.
