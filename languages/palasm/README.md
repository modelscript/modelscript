# `@modelscript/palasm`

**PALASM / ABEL / CUPL** (1978–1983, Monolithic Memories Inc. / Data I/O / Assisted Technology) language support for ModelScript.

## Historical & Technical Overview

Introduced by John Birkner at Monolithic Memories Inc. (MMI) in 1978, **PALASM** (Programmable Array Logic Assembler) was the pioneering hardware description language for fuse-programmable PAL devices (`PAL16L8`, `PAL16R8`, `PAL20L8`, `PAL22V10`). It was followed in 1983 by Data I/O's **ABEL** (Advanced Boolean Expression Language) and Assisted Technology's **CUPL** (Compiler for Universal Programmable Logic), which added high-level module blocks, `ISTYPE` pin attributes, registered D-flip-flop equations (`:=`), and finite-state machine `STATE_DIAGRAM` specifications.

## Capabilities

- **WASM GLR Grammar (`@modelscript/dsl`)**: Declarative grammar specification (`palasmLanguage`) covering PALASM2 (`CHIP`, `PIN`, `EQUATIONS`, `/`, `*`, `+`, `:+:`), ABEL (`MODULE`, `TITLE`, `PIN ... ISTYPE`, `STATE_DIAGRAM`, `!`, `&`, `#`, `$`, `:=`), and CUPL (`Device`, `PIN ... = ...`, `.D` extensions, `/* ... */` comments).
- **Cleanroom Parser (`parsePalasm`)**: Extracts chip/module metadata, physical pin assignments, active-low polarity, combinational/registered equations, and state-machine transitions with exact source spans.
- **Static Linter (`lintPalasm`)**: Validates syntax (`PAL1001`), duplicate/undefined signals (`PAL2001`, `PAL2002`), pin number conflicts (`PAL3001`, `PAL3002`), registered/combinatorial mismatches (`PAL3003`), and missing `END` or empty equation blocks (`PAL4001`, `PAL4002`).
- **DAE Lowering (`lowerPalasmToDae`)**: Lowers input/output pins as `VarType.Boolean` variables and combinational/registered Boolean equations directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **LSP & Workspace Indexing**: Provides `palasmIndexing` (`.pal`, `.abl`, `.pld`, `.cupl`, and `CHIP`/`MODULE` + `EQUATIONS` content sniffing), diagnostics, document symbols, hover docs, and completions.
