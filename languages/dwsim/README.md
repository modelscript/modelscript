# @modelscript/dwsim

**Maturity:** Pre-Alpha · **Extensions:** `.dwxmz`, `.dwsim.xml`, `.xml`

DWSIM XML chemical process flowsheet engineering language package for ModelScript. Features a WASM GLR XML parser (`parseDwsim`), workspace symbol indexing, stream/topology/thermodynamic validation (`lintDwsim`, codes `M9601`–`M9608`), direct `DAEBuilder` material/energy balance lowering (`lowerDwsimToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                         | Description                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `src/index.ts`               | Public package exports                                                             |
| `src/language.ts`            | `dwsimLanguage` WASM GLR definition, indexing, and LSP actions                     |
| `src/types.ts`               | DWSIM simulation, property package, stream, unit op, and connection AST types      |
| `src/errors.ts`              | `DwsimErrorCode` diagnostic registry (`M9601`–`M9608`)                             |
| `src/parser/dwsim-parser.ts` | `parseDwsim` DWSIM XML flowsheet parser                                            |
| `src/lints/dwsim-linter.ts`  | `lintDwsim` dangling connections, missing property package, and T/P validation     |
| `src/dae/dwsim-to-dae.ts`    | `lowerDwsimToDae` stream T/P/flow & unit energy balance lowering into `DAEBuilder` |
| `src/lsp.ts`                 | LSP validation, document symbols, and hover providers                              |
| `tests/dwsim.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP        |

## Scripts

| Command             | Description                               |
| ------------------- | ----------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile  |
| `npm test`          | Run DWSIM parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`     |
| `npm run typecheck` | Run `tsc --noEmit` type verification      |
| `npm run clean`     | Remove `dist/` build artifacts            |
