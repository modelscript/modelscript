# @modelscript/vec

**Maturity:** Pre-Alpha · **Extensions:** `.vec`

VEC (Vehicle Electric Container / VDA 4968) XML harness language package for ModelScript. Parses VEC XML documents using `@modelscript/dsl/xml` (`parseXmlWithWasmParser`) preserving exact XML CST node byte spans, normalizes wire cross-sections, lengths, 85 °C copper ampacity, ASIL safety levels, and splice shared resources, and emits `VecContent`, `ConnectorHousingRole`, `Splice`, `Cavity`, and `WireRole` symbols into `UnifiedWorkspace`.

## Package Structure

| Path                | Description                                                               |
| ------------------- | ------------------------------------------------------------------------- |
| `src/index.ts`      | Public package exports                                                    |
| `src/language.ts`   | `vecLanguage` definition and ontology mappings                            |
| `src/indexing.ts`   | Lossless XML CST indexer (`parseXmlWithWasmParser`) for VEC documents     |
| `tests/vec.test.ts` | Unit tests covering XML CST spans, ampacity, splices, and ASIL resolution |

## Scripts

| Command             | Description                          |
| ------------------- | ------------------------------------ |
| `npm run build`     | Compile TypeScript sources           |
| `npm test`          | Run VEC unit tests                   |
| `npm run typecheck` | Run `tsc --noEmit` type verification |
| `npm run clean`     | Remove `dist/` build artifacts       |
