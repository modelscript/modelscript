# `@modelscript/avl`

Cleanroom ModelScript language package for **Athena Vortex Lattice (AVL) & XFOIL** (1986–1988, Mark Drela, MIT).

## Historical & Technical Overview

Developed by Mark Drela and Harold Youngren at the MIT Department of Aeronautics and Astronautics between 1986 and 1988, **XFOIL** (subsonic airfoil analysis and design with coupled inviscid panel method and integral boundary layer) and **AVL** (Athena Vortex Lattice method for extended vortex-lattice aerodynamic and flight-dynamics modeling of rigid aircraft configurations) established the canonical plain-text input formats for classical aerodynamic design.

`@modelscript/avl` provides:

- **Declarative WASM GLR Grammar (`src/language.ts`)**: `@modelscript/dsl` specification covering `.avl`, `.mass`, `.run`, and `.airfoil` inputs.
- **Cleanroom Parser (`src/parser/index.ts`)**: Parses AVL aircraft decks (`Mach`, `Sref`, `Cref`, `Bref`, `SURFACE`, `YDUPLICATE`, `SECTION`, `NACA`, `AFILE`, `CONTROL`, `CDCL`, `BODY`), mass tables (`.mass`), run cases (`.run`), and XFOIL coordinate files (`.airfoil`) with full line/column source spans and `!`/`#` comment handling.
- **Semantic Linting (`src/lints/index.ts`)**: Domain checks (`AVL1001`–`AVL4003`) for malformed numeric data, duplicate surfaces/controls, invalid reference geometry (`Sref`/`Cref`/`Bref`), invalid chords/Mach numbers, and airfoil coordinate ordering.
- **DAE Arena Lowering (`src/dae/index.ts`)**: Lowers reference geometry (`Sref`, `Cref`, `Bref`, `Mach`, `Xref`, `Yref`, `Zref`), vortex-lattice aspect ratio and Prandtl-Glauert compressibility factor (`beta_PG`), aerodynamic lift/drag parameters (`CL`, `CD`, `CD0`, `CL_alpha`), control surface gains, and airfoil geometry into `@modelscript/runtime`'s `DAEBuilder`.
- **Workspace Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: UnifiedWorkspace symbol indexing, diagnostics, document symbols, hover documentation, and completions.
