# @modelscript/abc

**Maturity:** Pre-Alpha · **Extensions:** `.abc`

ABC Music Notation language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), exact rational barline duration validation, tune header checks, and LSP services.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses ABC information field headers (`X:`, `T:`, `M:`, `L:`, `Q:`, `K:`), `%` comments, barlines (`|`, `||`, `|]`, `|:`, `:|`), notes/rests with accidentals/octaves/lengths, and chords (`[...]`).
- **Header & Meter Lints (`ABC2001`, `ABC2002`, `ABC2003`):** Checks required tune headers (`X:`, `T:`, `K:`) and validates `M:` meter and `L:` unit note length fields.
- **Exact Rational Barline Balance (`ABC3001`):** Verifies each bar's duration sum against `M:`/`L:` using exact GCD-reduced `Rational` fractions, tolerating upbeat/pickup anacrusis first bars.
- **LSP Services (`src/lsp.ts`):** `validateAbc`, `getAbcDocumentSymbols`, `getAbcHover`, `getAbcCompletions`.

## Scripts

```bash
pnpm --filter @modelscript/abc build
pnpm --filter @modelscript/abc test
pnpm --filter @modelscript/abc lint
pnpm --filter @modelscript/abc typecheck
```
