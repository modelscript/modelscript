# @modelscript/conllu

**Maturity:** Pre-Alpha · **Extensions:** `.conllu`

Universal Dependencies CoNLL-U language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), static UD v2 validator, and standoff-span lowering.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses CoNLL-U `# key = value` metadata comments, `#` free comments, 10-column tab-separated token lines, multiword token ranges (`1-2`), empty nodes (`1.1`), and blank sentence separators.
- **Static Linter (`lintConlluDocument`, `lintConlluSource`):** Validates 10-column structure (`C2001`), UD v2 17-tag UPOS inventory (`C2002`), HEAD bounds (`C3001`), dependency cycles (`C3002`), and single-root invariants (`C3003`, `C3004`).
- **Standoff Span Lowering (`lowerConlluToStandoffSpans`):** Reconstructs surface sentence text respecting `SpaceAfter=No` and multiword tokens, producing `sentence`, `token`, `multiword`, and `dependency-edge` records.

## Scripts

```bash
pnpm --filter @modelscript/conllu build
pnpm --filter @modelscript/conllu test
pnpm --filter @modelscript/conllu lint
pnpm --filter @modelscript/conllu typecheck
```
