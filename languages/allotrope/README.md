# @modelscript/allotrope

**Maturity:** Pre-Alpha · **Extensions:** `.asm.json`, `.allotrope.json`

Allotrope Simple Model (ASM) analytical chemistry and bioprocess JSON language package for ModelScript. Features a WASM GLR JSON parser (`parseAllotrope`), workspace symbol indexing, ASM manifest/unit/peak validation (`lintAllotrope`, codes `M9601`–`M9608`), direct `DAEBuilder` instrument channel lowering (`lowerAllotropeToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                             | Description                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------- |
| `src/index.ts`                   | Public package exports                                                              |
| `src/language.ts`                | `allotropeLanguage` WASM GLR JSON definition, indexing, and LSP actions             |
| `src/types.ts`                   | ASM manifest, measurement aggregate, chromatography peak, and data cube AST types   |
| `src/errors.ts`                  | `AllotropeErrorCode` diagnostic registry (`M9601`–`M9608`)                          |
| `src/parser/allotrope-parser.ts` | `parseAllotrope` ASM JSON parser                                                    |
| `src/lints/allotrope-linter.ts`  | `lintAllotrope` manifest, measurement unit, and peak area/retention time validation |
| `src/dae/allotrope-to-dae.ts`    | `lowerAllotropeToDae` instrument measurement channel lowering into `DAEBuilder`     |
| `src/lsp.ts`                     | LSP validation, document symbols, and hover providers                               |
| `tests/allotrope.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP         |

## Scripts

| Command             | Description                                   |
| ------------------- | --------------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile      |
| `npm test`          | Run Allotrope parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`         |
| `npm run typecheck` | Run `tsc --noEmit` type verification          |
| `npm run clean`     | Remove `dist/` build artifacts                |
