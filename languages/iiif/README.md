# @modelscript/iiif

**Maturity:** Pre-Alpha · **Extensions:** `.iiif.json`, `.iiif`

IIIF Presentation API 3.0 manifest language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR JSON parser).

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** RFC 8259 JSON CST with exact source offsets for IIIF Presentation 3.0 manifests.
- **Static Linter (`lintIiifDocument`, `lintIiifSource`):**
  - `IIIF1001`: JSON syntax / parse error
  - `IIIF2001`: Missing or invalid `@context` (`http://iiif.io/api/presentation/3/context.json`)
  - `IIIF2002`: Missing required `id` property
  - `IIIF2003`: Missing required `type` property
  - `IIIF2004`: Missing required `items` array property
  - `IIIF3001`: Invalid `xywh=x,y,w,h` media-fragment bounds (malformed, negative/zero dimensions, or exceeding target canvas `width`/`height`)
  - `IIIF3002`: Broken canvas target reference
- **TEI <-> IIIF Alignment Helper (`extractIiifCanvasZones`):** Extracts canvas IDs, dimensions (`width`/`height`), and annotated `xywh` regions for cross-language correspondence with TEI `<surface>` and `<zone>` elements.

## Scripts

```bash
pnpm --filter @modelscript/iiif build
pnpm --filter @modelscript/iiif test
pnpm --filter @modelscript/iiif lint
pnpm --filter @modelscript/iiif typecheck
```
