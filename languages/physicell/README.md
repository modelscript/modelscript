# @modelscript/physicell

**Maturity:** Pre-Alpha · **Extensions:** `.physicell.xml`, `.multicellds.xml`, `.xml`

PhysiCell / MultiCellDS XML multicellular agent-based simulation language package for ModelScript. Features a WASM GLR XML parser (`parsePhysicell`), workspace symbol indexing, microenvironment/domain/time-step validation (`lintPhysicell`, codes `M9701`–`M9708`), direct `DAEBuilder` substrate diffusion/decay and cell population ODE lowering (`lowerPhysicellToDae`), and LSP diagnostics, symbols, and hover services.

## Package Structure

| Path                             | Description                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------- |
| `src/index.ts`                   | Public package exports                                                              |
| `src/language.ts`                | `physicellLanguage` WASM GLR XML definition, indexing, and LSP actions              |
| `src/types.ts`                   | PhysiCell domain, overall, microenvironment substrates, and cell definitions AST    |
| `src/errors.ts`                  | `PhysiCellErrorCode` diagnostic registry (`M9701`–`M9708`)                          |
| `src/parser/physicell-parser.ts` | `parsePhysicell` PhysiCell / MultiCellDS XML parser                                 |
| `src/lints/physicell-linter.ts`  | `lintPhysicell` diffusion/decay, domain bounds, and `dt` validation                 |
| `src/dae/physicell-to-dae.ts`    | `lowerPhysicellToDae` substrate diffusion/decay & cell ODE lowering to `DAEBuilder` |
| `src/lsp.ts`                     | LSP validation, document symbols, and hover providers                               |
| `tests/physicell.test.ts`        | Unit and integration tests covering parsing, linting, DAE lowering, and LSP         |

## Scripts

| Command             | Description                                   |
| ------------------- | --------------------------------------------- |
| `npm run build`     | Build WASM GLR parser tables and compile      |
| `npm test`          | Run PhysiCell parser, linter, DAE & LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`         |
| `npm run typecheck` | Run `tsc --noEmit` type verification          |
| `npm run clean`     | Remove `dist/` build artifacts                |
