# @modelscript/kbl

**Maturity:** Pre-Alpha · **Extensions:** `.kbl`

KBL (Kabelbaumliste / VDA 4964) XML harness language package for ModelScript. Parses KBL XML files using `@modelscript/dsl/xml` (`parseXmlWithWasmParser`) preserving exact XML CST node byte spans, normalizes wire gauges, lengths, 85 °C copper ampacity, ASIL safety levels, and splice shared resources, and emits `Harness`, `ConnectorOccurrence`, `Splice`, `Cavity`, and `WireOccurrence` symbols into `UnifiedWorkspace`.

## Package Structure

| Path                | Description                                                               |
| ------------------- | ------------------------------------------------------------------------- |
| `src/index.ts`      | Public package exports                                                    |
| `src/language.ts`   | `kblLanguage` definition and ontology mappings                            |
| `src/indexing.ts`   | Lossless XML CST indexer (`parseXmlWithWasmParser`) for KBL documents     |
| `tests/kbl.test.ts` | Unit tests covering XML CST spans, ampacity, splices, and ASIL resolution |

## Scripts

| Command             | Description                          |
| ------------------- | ------------------------------------ |
| `npm run build`     | Compile TypeScript sources           |
| `npm test`          | Run KBL unit tests                   |
| `npm run typecheck` | Run `tsc --noEmit` type verification |
| `npm run clean`     | Remove `dist/` build artifacts       |
