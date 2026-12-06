# @modelscript/dexpi

**Maturity:** Pre-Alpha · **Extensions:** `.dexpi`, `.pid.xml`

DEXPI / Proteus XML Process & Instrumentation Diagram (P&ID) engineering language package for ModelScript. Features a WASM GLR XML parser (`parseDexpi`), workspace symbol indexing, structural topology and tag validation (`lintDexpi`, codes `M8901`–`M8908`), direct `DAEBuilder` flow/pressure topology lowering (`lowerDexpiToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                         | Description                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `src/index.ts`               | Public package exports                                                       |
| `src/language.ts`            | `dexpiLanguage` WASM GLR definition, indexing, and LSP actions               |
| `src/types.ts`               | DEXPI `<PlantModel>`, equipment, nozzles, piping, and instrument AST types   |
| `src/errors.ts`              | `DexpiErrorCode` diagnostic registry (`M8901`–`M8908`)                       |
| `src/parser/dexpi-parser.ts` | `parseDexpi` Proteus XML P&ID parser                                         |
| `src/lints/dexpi-linter.ts`  | `lintDexpi` duplicate tag, dangling connection, and equipment class checking |
| `src/dae/dexpi-to-dae.ts`    | `lowerDexpiToDae` flow/pressure topology lowering into `DAEBuilder`          |
| `src/lsp.ts`                 | LSP validation, document symbols, and hover providers                        |
| `tests/dexpi.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP  |

## Scripts

| Command             | Description                               |
| ------------------- | ----------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile  |
| `npm test`          | Run DEXPI parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`     |
| `npm run typecheck` | Run `tsc --noEmit` type verification      |
| `npm run clean`     | Remove `dist/` build artifacts            |
