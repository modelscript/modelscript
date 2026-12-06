# `@modelscript/ris`

RIS (Research Information Systems) tagged bibliographic format language package for ModelScript (`.ris`), powered by `@modelscript/dsl`.

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Line-oriented RIS grammar (`TY  - ...` through `ER  - ...`) with zero unresolved LR conflicts.
- **Static Linting (`src/lints.ts`)**:
  - `RIS1001` (`parse-error`): Syntax errors in RIS files.
  - `RIS2001` (`malformed-tag-line`): Malformed tag line (expected `^[A-Z0-9]{2}  - `).
  - `RIS3001` (`missing-ty`): Record missing opening `TY` tag.
  - `RIS3002` (`missing-er`): Record missing closing `ER` terminator tag.
  - `RIS3003` (`invalid-year`): Invalid publication year or date in `PY` / `Y1`.
- **CSL-JSON Projection (`src/csl.ts`)**: `risToCslJson(source)` converts RIS records into standard CSL-JSON items.
- **LSP Services (`src/lsp.ts`)**: `validateRis`, `getRisDocumentSymbols`, `getRisHover`, and `getRisCompletions`.
