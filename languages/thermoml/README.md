# @modelscript/thermoml

**Maturity:** Pre-Alpha · **Extensions:** `.thermoml`, `.tml.xml`, `.xml`

IUPAC ThermoML XML thermophysical and thermodynamic property data language package for ModelScript. Features a WASM GLR XML parser (`parseThermoML`), workspace symbol indexing, compound reference / T-P / mole fraction validation (`lintThermoML`, codes `M9651`–`M9658`), direct `DAEBuilder` observable and uncertainty bound lowering (`lowerThermoMLToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                            | Description                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`                  | Public package exports                                                         |
| `src/language.ts`               | `thermomlLanguage` WASM GLR definition, indexing, and LSP actions              |
| `src/types.ts`                  | ThermoML `<DataReport>`, `Compound`, `PureOrMixtureData`, and `NumValues` AST  |
| `src/errors.ts`                 | `ThermoMLErrorCode` diagnostic registry (`M9651`–`M9658`)                      |
| `src/parser/thermoml-parser.ts` | `parseThermoML` IUPAC ThermoML XML parser                                      |
| `src/lints/thermoml-linter.ts`  | `lintThermoML` compound ref, T/P, and mole fraction sum validation             |
| `src/dae/thermoml-to-dae.ts`    | `lowerThermoMLToDae` observable & uncertainty bound lowering into `DAEBuilder` |
| `src/lsp.ts`                    | LSP validation, document symbols, and hover providers                          |
| `tests/thermoml.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP    |

## Scripts

| Command             | Description                                  |
| ------------------- | -------------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile     |
| `npm test`          | Run ThermoML parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`        |
| `npm run typecheck` | Run `tsc --noEmit` type verification         |
| `npm run clean`     | Remove `dist/` build artifacts               |
