# `@modelscript/excellon` — Excellon NC Drill (1970s–1980s)

`@modelscript/excellon` provides a declarative `@modelscript/dsl` WASM GLR grammar, cleanroom parser, static/DFM linter, `DAEBuilder` arena lowering, UnifiedWorkspace indexer, and LSP services for **Excellon NC Drill** files (`.drl`, `.xln`, `.exc`).

## Historical & Technical Overview

Introduced by **Excellon Automation** in the 1970s and standardized through Format 1 and Format 2 (`FMAT,1` / `FMAT,2`) during the 1980s, the Excellon NC Drill format is the standard PCB manufacturing companion to Gerber RS-274X photoplotter layers. It drives CNC drilling and routing spindles via compact ASCII records:

- **Header (`M48` ... `%`)**: Unit system (`INCH` / `METRIC`), zero suppression (`TZ` trailing zeros kept, `LZ` leading zeros kept), format version (`FMAT,2`), and drill tool table (`T01C0.015`, `T02C0.035`).
- **Body (`%` ... `M30`)**: Coordinate mode (`G90` absolute / `G91` incremental), drill mode (`G05`), tool selection (`T01`), modal XY drill hit coordinates (`X01250Y02500`), canned linear slots (`G85`), semicolon comments (`;`), and end-of-program (`M30`).

## Architecture

- **Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification compiling to WASM GLR parse tables via `buildParser`.
- **Parser (`src/parser/index.ts`)**: Cleanroom parser decoding zero-suppressed coordinates, modal axes, tool definitions, drill hits, and `G85` slots with full source spans.
- **Linter (`src/lints/index.ts`)**: Diagnostic checks (`EXC1001`–`EXC4003`) for syntax errors, duplicate/undefined tools, drilling without an active tool, invalid diameters, missing header/program terminators, and unused tools.
- **DAE Lowering (`src/dae/index.ts`)**: Lowers tool diameters, per-tool and total drill hit counts, bounding-box dimensions, removed hole area, and cumulative spindle travel dynamics directly into `@modelscript/runtime`'s `DAEBuilder`.
- **Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: Extension and content-sniffing workspace indexing, diagnostics, document symbols, hover tooltips, and completions.
