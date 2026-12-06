# @modelscript/batchml

**Maturity:** Pre-Alpha · **Extensions:** `.batchml`, `.b2mml.xml`

ANSI/ISA-88 BatchML / B2MML Master Recipe engineering language package for ModelScript. Features a WASM GLR XML parser (`parseBatchml`), workspace symbol indexing, sequential procedure logic and equipment requirement validation (`lintBatchml`, codes `M8951`–`M8958`), direct `DAEBuilder` discrete state-machine lowering (`lowerBatchmlToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                           | Description                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `src/index.ts`                 | Public package exports                                                        |
| `src/language.ts`              | `batchmlLanguage` WASM GLR definition, indexing, and LSP actions              |
| `src/types.ts`                 | ISA-88 MasterRecipe, Step, Transition, RecipeElement, and EquipmentReq types  |
| `src/errors.ts`                | `BatchmlErrorCode` diagnostic registry (`M8951`–`M8958`)                      |
| `src/parser/batchml-parser.ts` | `parseBatchml` ISA-88 BatchML XML parser                                      |
| `src/lints/batchml-linter.ts`  | `lintBatchml` unreachable step, duplicate ID, and equipment requirement lints |
| `src/dae/batchml-to-dae.ts`    | `lowerBatchmlToDae` discrete state-machine lowering into `DAEBuilder`         |
| `src/lsp.ts`                   | LSP validation, document symbols, and hover providers                         |
| `tests/batchml.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP   |

## Scripts

| Command             | Description                                 |
| ------------------- | ------------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile    |
| `npm test`          | Run BatchML parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`       |
| `npm run typecheck` | Run `tsc --noEmit` type verification        |
| `npm run clean`     | Remove `dist/` build artifacts              |
