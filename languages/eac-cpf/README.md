# `@modelscript/eac-cpf`

Encoded Archival Context — Corporate Bodies, Persons, and Families (EAC-CPF XML) language package for ModelScript (`.eac`, `.eac-cpf.xml`), powered by `@modelscript/dsl` `xmlRules`.

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Uses `xmlRules` from `@modelscript/dsl` with zero unresolved LR conflicts.
- **Static Linting (`src/lints.ts`)**:
  - `EAC1001` (`parse-error`): XML syntax errors.
  - `EAC1002` (`mismatched-tag`): Mismatched XML opening and closing tags.
  - `EAC3001` (`missing-control`): Missing `<control>` element inside `<eac-cpf>`.
  - `EAC3002` (`missing-cpf-description`): Missing `<cpfDescription>` element inside `<eac-cpf>`.
  - `EAC3003` (`missing-identity`): Missing `<identity>` element inside `<cpfDescription>`.
  - `EAC4001` (`invalid-entity-type`): Invalid `<entityType>` value (expected `person`, `corporateBody`, or `family`).
  - `EAC4002` (`inverted-exist-dates`): Inverted `<existDates>` range (`<fromDate>` is later than `<toDate>`).
- **LSP Services (`src/lsp.ts`)**: `validateEacCpf`, `getEacCpfDocumentSymbols`, `getEacCpfHover`, and `getEacCpfCompletions`.
