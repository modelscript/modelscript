# `@modelscript/mods`

Library of Congress Metadata Object Description Schema (MODS XML) language package for ModelScript (`.mods`, `.mods.xml`), powered by `@modelscript/dsl` `xmlRules`.

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Uses `xmlRules` from `@modelscript/dsl` with zero unresolved LR conflicts.
- **Static Linting (`src/lints.ts`)**:
  - `MODS1001` (`parse-error`): XML syntax errors.
  - `MODS1002` (`mismatched-tag`): Mismatched XML opening and closing tags.
  - `MODS3001` (`missing-title-info`): Missing `<titleInfo>` element inside `<mods>`.
  - `MODS3002` (`missing-title`): Missing `<title>` element inside `<titleInfo>` of `<mods>`.
  - `MODS4001` (`invalid-role-term`): Invalid `<roleTerm>` value or `@type` attribute (`text` | `code`).
- **CSL-JSON Projection (`src/csl.ts`)**: `modsToCslJson(source)` converts MODS records into standard CSL-JSON items.
- **LSP Services (`src/lsp.ts`)**: `validateMods`, `getModsDocumentSymbols`, `getModsHover`, and `getModsCompletions`.
