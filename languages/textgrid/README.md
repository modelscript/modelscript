# @modelscript/textgrid

**Maturity:** Pre-Alpha · **Extensions:** `.textgrid`

Praat TextGrid (`ooTextFile`) speech and phonetic annotation language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) with static semantic linting and LSP tooling.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses Praat `ooTextFile` `TextGrid` headers (`File type`, `Object class`, `xmin`, `xmax`, `tiers? <exists>`, `size`), `IntervalTier` tiers (`intervals [M]:`), and `TextTier` point tiers (`points [M]:`, `number`, `mark`).
- **Static Linter (`lintTextGridDocument`, `lintTextGridSource`):**
  - `TG1001` (`parse-error`): TextGrid syntax error
  - `TG2001` (`invalid-bounds`): `xmin > xmax` on document, tier, or interval
  - `TG2002` (`tier-out-of-bounds`): Tier bounds exceed global `[xmin, xmax]`
  - `TG2003` (`interval-overlap-or-order`): Overlapping or out-of-order intervals or points
  - `TG2004` (`size-mismatch`): Declared `size` does not match tier/item count
- **LSP Helpers (`src/lsp.ts`):** `validateTextGrid`, `getTextGridDocumentSymbols`, `getTextGridHover`, `getTextGridCompletions`.

## Scripts

```bash
pnpm --filter @modelscript/textgrid build
pnpm --filter @modelscript/textgrid test
pnpm --filter @modelscript/textgrid lint
pnpm --filter @modelscript/textgrid typecheck
```
