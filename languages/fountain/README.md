# @modelscript/fountain

**Maturity:** Pre-Alpha · **Extensions:** `.fountain`

Plain-text Fountain screenplay and drama markup parser, structural linter, speaker co-occurrence network extractor, and LSP services for ModelScript, compiled to a native WebAssembly GLR parser via `@modelscript/dsl`.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses Fountain title pages, sections (`#`), synopses (`=`), scene headings (`INT.`/`EXT.`/forced `.`), character cues (`@...` and uppercase cues), parentheticals, dialogue, transitions (`...TO:` and `>`), and action lines.
- **Static Linter (`lintFountainDocument`, `lintFountainSource`):**
  - `F1001`: Syntax errors from the GLR CST
  - `F2001`: Empty or malformed scene heading
  - `F2002`: Empty title page key or value
  - `F3001`: Dialogue or parenthetical missing a preceding character cue
- **Speaker Network Extraction (`extractSpeakerNetwork`):** Computes character lists, dialogue turn counts, and scene co-occurrence edges.
- **LSP Services (`src/lsp.ts`):** `getFountainDocumentSymbols`, `getFountainHover`, `getFountainCompletions`, and `validateFountain`.

## Scripts

```bash
pnpm --filter @modelscript/fountain build
pnpm --filter @modelscript/fountain test
pnpm --filter @modelscript/fountain lint
pnpm --filter @modelscript/fountain typecheck
```
