# @modelscript/gedcom

**Maturity:** Pre-Alpha · **Extensions:** `.ged`, `.gedcom`

GEDCOM 5.5.1 / 7.0 genealogical data parser, kinship & chronological integrity linter, and LSP services for ModelScript, compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses line-oriented GEDCOM records (`0 HEAD`, `0 @I1@ INDI`, `1 NAME ...`, `1 BIRT`, `2 DATE ...`, `0 @F1@ FAM`, `1 HUSB`, `1 WIFE`, `1 CHIL`, `0 TRLR`).
- **Static Genealogical Linter (`lintGedcomDocument`, `lintGedcomSource`):**
  - `G1001`: Syntax errors from the GLR CST
  - `G2001`: Missing `0 HEAD` header or `0 TRLR` trailer record
  - `G3001`: Broken `@XREF@` pointer reference
  - `G4001`: Parent-child ancestor cycles across `FAM` / `INDI` links
  - `G4002`: Child-born-before-parent chronological anachronism
- **LSP Services (`src/lsp.ts`):** `getGedcomDocumentSymbols`, `getGedcomHover`, `getGedcomCompletions`, `getGedcomDefinition`, and `validateGedcom`.

## Scripts

```bash
pnpm --filter @modelscript/gedcom build
pnpm --filter @modelscript/gedcom test
pnpm --filter @modelscript/gedcom lint
pnpm --filter @modelscript/gedcom typecheck
```
