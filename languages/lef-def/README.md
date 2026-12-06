# `@modelscript/lef-def` — Cadence LEF / DEF

Cleanroom ModelScript language package for **Cadence LEF / DEF** (Library Exchange Format & Design Exchange Format, 1990s, Cadence Design Systems).

## Historical & Technical Overview

Introduced in the 1990s by Cadence Design Systems (and later standardized under Si2 / OpenAccess), **LEF** (`.lef`) and **DEF** (`.def`) serve as the industry-standard ASCII interchange formats for VLSI ASIC physical design, place-and-route, and floorplanning:

- **LEF (Library Exchange Format):** Describes process technology design rules (`VERSION`, `UNITS`, `LAYER`, `VIA`, `SITE`) and abstract standard-cell / hard-macro views (`MACRO`, `CLASS`, `SIZE`, `PIN`, `OBS`, `END LIBRARY`), hiding proprietary transistor-level geometries while exposing pin coordinates, blockages, and routing track pitches.
- **DEF (Design Exchange Format):** Captures the physical netlist and floorplan of an integrated circuit (`VERSION`, `DESIGN`, `UNITS`, `DIEAREA`, `COMPONENTS`, `PINS`, `NETS`, `END DESIGN`), linking placed cell instances to LEF macros and defining signal connectivity.

## Package Modules

- `src/language.ts`: Declarative `@modelscript/dsl` WASM GLR grammar (`lefDefLanguage`).
- `src/parser/index.ts`: Cleanroom LEF/DEF parser (`parseLefDef`) with `#` comment handling, line/column spans, and error recovery.
- `src/indexing.ts`: UnifiedWorkspace indexer (`lefDefIndexing`) with `.lef`/`.def` extension and content sniffing.
- `src/lints/index.ts`: Physical & structural linter (`lintLefDef`, codes `LEFDEF1001`–`LEFDEF4001`).
- `src/dae/index.ts`: Direct DAE arena lowering (`lowerLefDefToDae`) mapping die area, metal layer pitch/width, macro sizes, and component/net counts into `DAEBuilder`.
- `src/lsp.ts`: LSP diagnostics, document symbols, hover documentation, and completions.
