# `@modelscript/ead3`

Encoded Archival Description 3 (EAD3 XML) language package for ModelScript (`.ead`, `.ead3.xml`), powered by `@modelscript/dsl` `xmlRules`.

## Features

- **Native WASM GLR XML Grammar (`src/language.ts`)**: Uses `xmlRules` from `@modelscript/dsl` with zero unresolved LR conflicts.
- **Static Linting (`src/lints.ts`)**:
  - `EAD1001` (`parse-error`): XML syntax errors.
  - `EAD1002` (`mismatched-tag`): Mismatched XML opening and closing tags.
  - `EAD3001` (`missing-control`): Missing `<control>` element inside `<ead>`.
  - `EAD3002` (`missing-archdesc`): Missing `<archdesc>` element inside `<ead>`.
  - `EAD3003` (`missing-did`): Missing `<did>` inside `<archdesc>` or component `<c>`/`<c01>`..`<c12>`.
  - `EAD3004` (`missing-unittitle`): Missing `<unittitle>` inside `<did>` of `<archdesc>` or component `<c>`/`<c01>`..`<c12>`.
  - `EAD4001` (`invalid-level`): Invalid `@level` attribute (must be one of `fonds`, `subfonds`, `series`, `subseries`, `file`, `item`, `collection`, `recordgrp`, `subgrp`, `class`, `otherlevel`).
- **LSP Services (`src/lsp.ts`)**: `getEad3DocumentSymbols`, `getEad3Hover`, `getEad3Completions`, and `validateEad3`.
