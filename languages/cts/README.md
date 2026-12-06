# `@modelscript/cts`

CITE/CTS Exchange (`.cex`) language package for ModelScript supporting `#!ctsdata`, `#!ctscatalog`, `#!citecollections`, `#!citerelationset`, CTS URN validation, static diagnostics, and LSP services.

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Conflict-free `@modelscript/dsl` specification for `.cex` block headers (`#!ctsdata`, `#!ctscatalog`, `#!citecollections`, `#!citerelationset`, etc.) and `#`-delimited records.
- **Static Linting (`src/lints.ts`)**:
  - `CTS1001` (`syntax-error`): Malformed CEX lines or missing `#` column delimiters.
  - `CTS2001` (`unknown-block-header`): Unrecognized `#!<block>` header.
  - `CTS3001` (`malformed-cts-urn`): Invalid `urn:cts:<namespace>:<work>:<passage>` structure.
  - `CTS3002` (`duplicate-passage-urn`): Duplicate passage URN inside `#!ctsdata`.
  - `CTS3003` (`empty-text-passage`): Empty text column in `#!ctsdata`.
- **LSP Services (`src/lsp.ts`)**: `getCtsDocumentSymbols`, `getCtsHover`, `getCtsCompletions`, and `validateCts`.
