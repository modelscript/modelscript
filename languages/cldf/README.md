# @modelscript/cldf

**Maturity:** Pre-Alpha · **Extensions:** `.cldf.json`

Cross-Linguistic Data Format (CLDF) Frictionless Table Schema JSON language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR JSON parser).

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** RFC 8259 JSON CST with exact source offsets for CLDF / CSVW metadata packages.
- **Static Linter (`lintCldfDocument`, `lintCldfSource`):**
  - `CLDF1001` (`parse-error`): JSON syntax / parse error
  - `CLDF2001` (`missing-context`): Missing or invalid `@context` (must reference `http://www.w3.org/ns/csvw`)
  - `CLDF2002` (`missing-conforms-to`): Missing or invalid `dc:conformsTo` CLDF module URI
  - `CLDF2003` (`missing-tables`): Missing `tables` array property
  - `CLDF3001` (`invalid-foreign-key`): `foreignKeys` reference pointing to a non-existent table `url` or column `name`
- **LSP Helpers (`src/lsp.ts`):** `getCldfDocumentSymbols`, `getCldfHover`, `getCldfCompletions`, `validateCldf`.

## Scripts

```bash
pnpm --filter @modelscript/cldf build
pnpm --filter @modelscript/cldf test
pnpm --filter @modelscript/cldf lint
pnpm --filter @modelscript/cldf typecheck
```
