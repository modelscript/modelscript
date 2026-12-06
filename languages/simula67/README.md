# `@modelscript/simula67`

**SIMULA 67** (1967, Kristen Nygaard & Ole-Johan Dahl, Norwegian Computing Center) language frontend, workspace indexer, linter, LSP service, and DAE arena compiler for ModelScript.

## Historical Background

Designed in Oslo by Ole-Johan Dahl and Kristen Nygaard as a general-purpose successor to SIMULA I (1962–1965), **SIMULA 67** introduced the foundational concepts of object-oriented programming—`CLASS` declarations, inheritance via prefix classes such as `PROCESS CLASS`, typed reference variables (`REF(ClassName)` with `:-` reference assignment), dynamic instantiation (`NEW`), type inspection (`INSPECT ... DO ...`), and quasi-parallel coroutine scheduling (`HOLD`, `ACTIVATE`, `PASSIVATE`) inside `SIMULATION` blocks.

## Package Architecture

- **`src/language.ts`**: Declarative `@modelscript/dsl` grammar specification (`simula67Language`) compiling to WebAssembly GLR parse tables via `buildParser`.
- **`src/parser/index.ts`**: Cleanroom recursive-descent parser (`parseSimula67`) producing a structured `Simula67Program` IR with full source spans and error recovery.
- **`src/indexing.ts`**: `UnifiedWorkspace` integration (`simula67Indexing`) with Simula-specific content sniffing for `.sim67` and `.sim` files (avoiding collisions with GPSS, SIMSCRIPT, and SIMPACK).
- **`src/lints/index.ts`**: Domain semantic diagnostics (`Simula67ErrorCode` `SIM671001`–`SIM674002`).
- **`src/dae/index.ts`**: Direct lowering (`lowerSimula67ToDae`) of process state variables, simulation parameters, `INSPECT` updates, and `HOLD`/clock rate equations into `@modelscript/runtime`'s `DAEBuilder`.
- **`src/lsp.ts`**: Diagnostics, document symbols, hover documentation, and completions.
