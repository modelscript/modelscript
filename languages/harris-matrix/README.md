# @modelscript/harris-matrix

**Maturity:** Pre-Alpha · **Extensions:** `.hm`, `.harris`

Archaeological Harris Matrix stratigraphic DSL implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), cycle/equivalence validation, EDTF chronological inversion checking, and transitive-reduction DAG layering.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses `matrix <Name> { unit <id> { type; period; edtf; above; below; cuts; equal; } }`.
- **Stratigraphic Validator (`lintHarrisMatrixDocument`):** Detects syntax errors (`HM1001`), duplicate units (`HM2001`), undefined context IDs (`HM2002`), self-references (`HM2003`), stratigraphic cycles including `cuts` and `equal` equivalences (`HM3001`), and EDTF chronological inversions (`HM4001`).
- **DAG Analysis (`computeHarrisMatrix`):** Computes equivalence classes, transitive-reduction DAG edges, topological strata layers, and diagnostics.

## Scripts

```bash
pnpm --filter @modelscript/harris-matrix build
pnpm --filter @modelscript/harris-matrix test
pnpm --filter @modelscript/harris-matrix lint
pnpm --filter @modelscript/harris-matrix typecheck
```
