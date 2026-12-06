# @modelscript/pds3

Cleanroom ModelScript language package for **NASA PDS3 ODL** (Planetary Data System Object Description Language, 1990, NASA Jet Propulsion Laboratory).

## Historical & Technical Overview

Introduced by NASA's Jet Propulsion Laboratory (JPL) in 1990 for the Planetary Data System Version 3 (PDS3) Standards Reference (JPL D-7669), the **Object Description Language (ODL)** provides a human- and machine-readable ASCII label format (`.lbl`, `.pds`, `.odl`) for archival planetary science telemetry, spacecraft imagery, and instrument calibration metadata across missions including Viking Orbiter, Voyager, Magellan, Mars Global Surveyor, and Cassini.

A PDS3 ODL label opens with `PDS_VERSION_ID = PDS3` and structures metadata through `KEY = value <unit>` attribute assignments, `^POINTER` file/record offsets, `/* ... */` block comments, hierarchical `OBJECT = ... / END_OBJECT` and `GROUP = ... / END_GROUP` containers, and a terminating `END` statement.

## Capabilities

- **DSL & WASM GLR Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification for PDS3 ODL labels, blocks, pointers, scalars, sequences, sets, and `<unit>` annotations.
- **Cleanroom Parser (`src/parser/index.ts`)**: Zero-dependency ODL parser extracting hierarchical `OBJECT`/`GROUP` blocks, `^POINTER` and scalar attributes, units, comments, and source spans.
- **Semantic Linter (`src/lints/index.ts`)**: Validates `PDS_VERSION_ID`, block closure and name matching, duplicate keywords within scope, unit expressions, and terminating `END` markers (`PDS31001`–`PDS34002`).
- **DAE Lowering (`src/dae/index.ts`)**: Lowers scalar numeric parameters, boolean flags, and optional `<X>_RATE` state differentials directly into `@modelscript/runtime`'s `DAEBuilder`.
- **Workspace Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: Content-sniffed `UnifiedWorkspace` indexing (`PDS_VERSION_ID`) plus diagnostics, document symbols, markdown hover, and completions.

## Examples

- [`examples/01-viking-image/viking.lbl`](./examples/01-viking-image/viking.lbl) — Viking Orbiter 1 Mars imaging label with `OBJECT = IMAGE` geometry and slant distance/exposure parameters.
- [`examples/02-mgs-mola/mola.odl`](./examples/02-mgs-mola/mola.odl) — Mars Global Surveyor MOLA laser altimeter calibration label with `GROUP = CALIBRATION` wavelength and pulse rate parameters.
