# @modelscript/elan

**Maturity:** Pre-Alpha · **Extensions:** `.eaf`

ELAN Annotation Format (EAF) XML language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) for time-aligned audio/video linguistic transcription, hierarchical tier validation, and LSP tooling.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses EAF XML documents (`<ANNOTATION_DOCUMENT>`, `<HEADER>`, `<TIME_ORDER>`, `<TIME_SLOT>`, `<TIER>`, `<ANNOTATION>`, `<ALIGNABLE_ANNOTATION>`, `<REF_ANNOTATION>`, `<ANNOTATION_VALUE>`, `<LINGUISTIC_TYPE>`).
- **Static Linter (`lintElanDocument`, `lintElanSource`):**
  - `ELAN1001` (`parse-error`): XML / EAF syntax error
  - `ELAN1002` (`mismatched-tag`): Opening and closing XML tag names do not match
  - `ELAN2001` (`undefined-time-slot`): Undefined `TIME_SLOT_REF1` or `TIME_SLOT_REF2`
  - `ELAN2002` (`missing-parent-tier`): Missing `PARENT_REF` target tier
  - `ELAN2003` (`undefined-annotation-ref`): Undefined `ANNOTATION_REF` target annotation
  - `ELAN3001` (`inverted-time-interval`): Inverted time interval (`TIME_VALUE(t1) > TIME_VALUE(t2)`)
  - `ELAN4001` (`duplicate-time-slot-id`): Duplicate `TIME_SLOT_ID`
  - `ELAN4002` (`duplicate-annotation-id`): Duplicate `ANNOTATION_ID`
- **LSP Helpers (`src/lsp.ts`):** `getElanDocumentSymbols`, `getElanHover`, `getElanCompletions`, `validateElan`.

## Scripts

```bash
pnpm --filter @modelscript/elan build
pnpm --filter @modelscript/elan test
pnpm --filter @modelscript/elan lint
pnpm --filter @modelscript/elan typecheck
```
