# @modelscript/a2l

**Maturity:** Pre-Alpha · **Extensions:** `.a2l`

ASAM MCD-2 MC / ASAP2 (`.a2l`) calibration language package for ModelScript. Features a lossless tokenizer and structured block parser tracking exact character byte offsets for `MEASUREMENT`, `CHARACTERISTIC`, `RECORD_LAYOUT`, and `COMPU_METHOD` blocks, emitting `Measurement` and `Characteristic` symbols with datatype, signedness, physical range, ECU address, unit, and `SYMBOL_LINK` correspondence metadata into `UnifiedWorkspace`.

## Package Structure

| Path                | Description                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `src/index.ts`      | Public package exports                                                                       |
| `src/language.ts`   | `a2lLanguage` definition and ontology mappings                                               |
| `src/indexing.ts`   | `.a2l` tokenizer, block parser, and workspace indexer                                        |
| `tests/a2l.test.ts` | Unit tests covering tokenization, byte offsets, `MEASUREMENT`, and `CHARACTERISTIC` indexing |

## Scripts

| Command             | Description                          |
| ------------------- | ------------------------------------ |
| `npm run build`     | Compile TypeScript sources           |
| `npm test`          | Run A2L unit tests                   |
| `npm run typecheck` | Run `tsc --noEmit` type verification |
| `npm run clean`     | Remove `dist/` build artifacts       |
