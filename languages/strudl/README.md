# `@modelscript/strudl` — MIT ICES STRUDL / GT STRUDL

Language package for **STRUDL** (**STRU**ctural **D**esign **L**anguage), developed in **1965** at the **Massachusetts Institute of Technology (MIT)** Civil Engineering Systems Laboratory as a flagship subsystem of **ICES** (Integrated Civil Engineering System) under Prof. Robert D. Logcher and colleagues, and later evolved into Georgia Tech's **GT STRUDL**.

## Historical Significance

ICES STRUDL pioneered problem-oriented structural engineering languages on IBM System/360 mainframes, allowing civil and structural engineers to describe:

- **Problem Headers & Units**: `STRUDL 'ID' 'TITLE'`, `UNITS KIPS FEET` / `UNITS KN METERS`
- **Structural Idealization**: `TYPE PLANE FRAME`, `TYPE PLANE TRUSS`, `TYPE SPACE FRAME`, `TYPE SPACE TRUSS`
- **Topology & Boundary Conditions**: `JOINT COORDINATES` (`SUPPORT`), `JOINT RELEASES`, `MEMBER INCIDENCES`
- **Section & Material Properties**: `MEMBER PROPERTIES`, `CONSTANTS` (`E`, `G`, `POISSON`, `DENSITY`)
- **Load Cases & Stiffness Analysis**: `LOADING`, `JOINT LOADS`, `MEMBER LOADS`, `STIFFNESS ANALYSIS`, `LIST`, `FINISH`
- **Comments**: `$` inline or full-line comments

## Package Capabilities

- **DSL Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification compiling to WebAssembly GLR parse tables (`strudlLanguage`) for `.strudl` and `.gti` files.
- **Cleanroom Parser (`src/parser/index.ts`)**: Parses STRUDL/GT STRUDL decks into a typed IR (`StrudlProgram`) with exact line/column/byte spans and `STR1001` diagnostics.
- **Static Linter (`src/lints/index.ts`)**: Validates joint/member uniqueness, referential integrity, material constants, degenerate zero-length members, support conditions, and deck termination (`STR1001`–`STR4002`).
- **Direct DAE Lowering (`src/dae/index.ts`)**: Lowers Young's modulus `E`, material constants, joint coordinates, support constraints, member lengths/stiffnesses, and structural DOF equilibrium equations directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
- **UnifiedWorkspace Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: Content sniffing (`STRUDL` + `JOINT COORDINATES`), hierarchical document symbols, hover documentation, and completions.
