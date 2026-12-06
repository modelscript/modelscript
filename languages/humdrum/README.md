# @modelscript/humdrum

**Maturity:** Pre-Alpha · **Extensions:** `.krn`

Humdrum `**kern` spine-based music representation parser, music-theoretic linter, and LSP services for ModelScript, compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses `!!` global comments, `!` local comments, `**kern` exclusive interpretations, `*M4/4` / `*k[...]` tandem interpretations, `*-` spine terminators, `=` barlines, and tab-separated spine data records.
- **Static & Voice-Leading Linter (`lintHumdrumDocument`, `lintHumdrumSource`):**
  - `H1001`: Syntax errors from the GLR CST
  - `H2001`: Inconsistent spine column count across records
  - `H2002`: Missing `*-` spine terminator
  - `H3001`: Invalid `**kern` duration/pitch token
  - `H4001`: Parallel fifths or octaves across adjacent 2+ spine chords
- **LSP Services (`src/lsp.ts`):** `getHumdrumDocumentSymbols`, `getHumdrumHover`, `getHumdrumCompletions`, and `validateHumdrum`.

## Scripts

```bash
pnpm --filter @modelscript/humdrum build
pnpm --filter @modelscript/humdrum test
pnpm --filter @modelscript/humdrum lint
pnpm --filter @modelscript/humdrum typecheck
```
