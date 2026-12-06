# @modelscript/lpf

**Maturity:** Pre-Alpha · **Extensions:** `.lpf.json`

Linked Places Format (LPF / GeoJSON-T) historical GIS language implementation for ModelScript, built with `@modelscript/dsl`'s native WebAssembly GLR JSON parser, spatio-temporal linter, and LSP services.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Built via `createJsonLanguage` from `@modelscript/dsl`.
- **Static Spatio-Temporal Linter (`lintLpfDocument`, `lintLpfSource`):**
  - `L1001`: JSON syntax errors from the GLR CST
  - `L2001`: Missing `type: "FeatureCollection"` or `features` array
  - `L2002`: Missing `@id` or `properties.title` on a feature
  - `L3001`: Inverted `when.timespans` (`start > end`)
  - `L3002`: Out-of-range WGS-84 coordinates (`lon < -180 || lon > 180 || lat < -90 || lat > 90`)
- **LSP Services (`src/lsp.ts`):** `getLpfDocumentSymbols`, `getLpfHover`, `getLpfCompletions`, and `validateLpf`.

## Scripts

```bash
pnpm --filter @modelscript/lpf build
pnpm --filter @modelscript/lpf test
pnpm --filter @modelscript/lpf lint
pnpm --filter @modelscript/lpf typecheck
```
