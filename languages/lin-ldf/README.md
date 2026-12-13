# @modelscript/lin-ldf

**Maturity:** Pre-Alpha · **Extensions:** `.ldf`

LIN Description File (`.ldf`) language package for ModelScript. Features a lossless tokenizer and structured parser tracking exact character byte offsets for `Nodes`, `Signals`, `Frames`, `Signal_encoding_types`, and `Signal_representation`, emitting `LinNode`, `LinFrame`, and `LinSignal` symbols with physical/raw range bounds and correspondence metadata into `UnifiedWorkspace`.

## Package Structure

| Path                    | Description                                                                    |
| ----------------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`          | Public package exports                                                         |
| `src/language.ts`       | `linLdfLanguage` definition and ontology mappings                              |
| `src/indexing.ts`       | `.ldf` tokenizer, structured parser, and workspace indexer                     |
| `tests/lin-ldf.test.ts` | Unit tests covering tokenization, byte offsets, encodings, and signal indexing |

## Scripts

| Command             | Description                          |
| ------------------- | ------------------------------------ |
| `npm run build`     | Compile TypeScript sources           |
| `npm test`          | Run LIN LDF unit tests               |
| `npm run typecheck` | Run `tsc --noEmit` type verification |
| `npm run clean`     | Remove `dist/` build artifacts       |
