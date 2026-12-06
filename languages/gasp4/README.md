# `@modelscript/gasp4`

Cleanroom **GASP IV** (Pritsker, 1974) combined continuous/discrete simulation language package for ModelScript.

## Historical & Technical Overview

Developed by A. Alan B. Pritsker in 1974 (_The GASP IV Simulation Language_, Wiley), GASP IV was one of the first Fortran-based simulation languages to unify **continuous state-space integration** with **discrete-event scheduling** and **state-event (threshold-crossing) detection**. It directly influenced later Pritsker languages including SLAM and SLAM II.

### Key Language Constructs

- **Continuous Dynamics (`SUBROUTINE STATE`)**: Defines state variables `SS(i)`, lagged states `SSL(i)`, and time derivatives `DD(i)` (`d(SS(i))/dt = DD(i)`), integrated via Runge-Kutta-England (RKE) stepping.
- **State Conditions (`SUBROUTINE SCOND`)**: Monitors continuous state thresholds (e.g. `IF (SS(1) .GE. 1650.0) CALL EVNTS(1)`) to trigger discrete events at exact crossing times.
- **Discrete Events (`SUBROUTINE EVNTS`)**: Processes scheduled and state-triggered events using entity attribute vectors `ATRIB(i)`.
- **Data & Statistics Directives**: `GEN`, `PARAM`, `STAT`, `HIST`, `TIMST`, and `FIN` control cards, plus Fortran column-1 `C` card comments.

### Package Capabilities

- **DSL Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` grammar (`gasp4Language`) compiling to WebAssembly GLR parse tables.
- **Parser (`src/parser/index.ts`)**: Cleanroom GASP IV parser (`parseGasp4`) producing typed IR (`Gasp4Program`) with exact byte offsets and 1-based line/column spans.
- **Static Linter (`src/lints/index.ts`)**: Semantic & structural diagnostics (`GASP41001`–`GASP44002`).
- **DAE Lowering (`src/dae/index.ts`)**: Lowers `PARAM` declarations, `SS(i)` state initializations, `DD(i)` differential equations (`der(SS_i) = ...`), and algebraic/discrete assignments directly into `@modelscript/runtime`'s `DAEBuilder` linear-memory arena.
- **LSP & Indexing (`src/lsp.ts`, `src/indexing.ts`)**: Diagnostics, document symbols, hover documentation, completions, and `UnifiedWorkspace` content sniffing for `.gasp` and `.g4` files.
