# @modelscript/wireviz

**Maturity:** Pre-Alpha · **Extensions:** `.wireviz.yml`, `.wv.yml`

WireViz YAML harness language package for ModelScript. Parses WireViz YAML documents using the `yaml` CST/AST (`parseDocument` with exact token byte ranges), normalizes wire gauges (`mm2` / `AWG`), lengths, 85 °C copper ampacity ratings, ASIL safety levels, and splice shared resources, and emits `Harness`, `Connector`, `Splice`, `Cavity`, and `Wire` symbols into `UnifiedWorkspace`.

## Package Structure

| Path                    | Description                                                                  |
| ----------------------- | ---------------------------------------------------------------------------- |
| `src/index.ts`          | Public package exports                                                       |
| `src/language.ts`       | `wirevizLanguage` definition, ontology mappings, and KiCad TGG rules         |
| `src/indexing.ts`       | YAML AST indexer (`parseDocument`) and ampacity/gauge/safety normalizers     |
| `tests/wireviz.test.ts` | Unit tests covering YAML AST offsets, ampacity, splices, and ASIL resolution |

## Scripts

| Command             | Description                          |
| ------------------- | ------------------------------------ |
| `npm run build`     | Compile TypeScript sources           |
| `npm test`          | Run WireViz unit tests               |
| `npm run typecheck` | Run `tsc --noEmit` type verification |
| `npm run clean`     | Remove `dist/` build artifacts       |
