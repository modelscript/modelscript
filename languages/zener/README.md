# @modelscript/zener

**Maturity:** Pre-Alpha · **Extensions:** `.zen`

Diode Zener (`.zen` Starlark) code-first electronic hardware and PCB design language package for ModelScript.

## Capabilities

- **Native WebAssembly GLR Parser (`dist/parser.wasm`):** Declarative `.zen` Starlark grammar compiled via `@modelscript/dsl` (`zenerGrammar`, `parseZener`).
- **Deterministic Sandboxed Starlark Elaboration (`evaluateZener`):** Evaluates `.zen` modules with bounded execution budgets into an elaborated `@modelscript/eda` `NetlistGraph`, BOM, `pinNetMap`, `io`/`config` declarations, and design `check()` records.
- **Code-to-PCB Compilation (`compileZenerToPcb`):** Compiles elaborated `.zen` designs into placed, autorouted, and DRC-verified `@modelscript/eda` `PCBLayout` artifacts.
- **Direct MNA `DAEBuilder` Lowering (`lowerZenerToDae`):** Lowers passive components and power rails into ModelScript's linear-memory `DAEBuilder` via Modified Nodal Analysis (MNA).
- **Pre-Flight Linting (`lintZener`):** Checks syntax, unresolved `load()` paths, duplicate components, sandboxed evaluation errors, failed `check()` assertions, dangling nets, and physical values (`Z1001`–`Z4003`).

## Package Structure

| Path                           | Description                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| `src/index.ts`                 | Public package entry point and barrel exports                                        |
| `src/language.ts`              | `zenerLanguage` `@modelscript/dsl` registration (`.zen`), indexing, and LSP settings |
| `src/grammar/zener-grammar.ts` | Declarative `.zen` Starlark grammar for WASM GLR compilation                         |
| `src/parser/zener-parser.ts`   | `.zen` parser and AST extraction (`parseZener`)                                      |
| `src/parser/wasm-loader.ts`    | Native WebAssembly GLR parser loader                                                 |
| `src/evaluator.ts`             | Sandboxed Starlark elaborator (`evaluateZener`)                                      |
| `src/stdlib.ts`                | `@stdlib/*` shims, physical unit parsing, and default footprint inference            |
| `src/dae/dae-lower.ts`         | `lowerZenerToDae` MNA lowering into linear-memory `DAEBuilder`                       |
| `src/pcb-compile.ts`           | `compileZenerToPcb` placement, autorouting, and DRC pipeline                         |
| `src/lints/index.ts`           | `lintZener` structural, netlist, and physical value linter (`Z1001`–`Z4003`)         |
| `src/indexing.ts`              | Workspace symbol indexing for `.zen` files                                           |
| `src/errors.ts`                | `ZenerErrorCode` diagnostic registry (`Z1001`–`Z4003`)                               |
| `src/types.ts`                 | AST, elaboration, and diagnostic TypeScript interfaces                               |

## Scripts

| Command                                      | Description                                         |
| -------------------------------------------- | --------------------------------------------------- |
| `pnpm --filter @modelscript/zener build`     | Build WASM GLR parser tables and compile TypeScript |
| `pnpm --filter @modelscript/zener test`      | Run Zener parser, evaluator, DAE, and PCB tests     |
| `pnpm --filter @modelscript/zener lint`      | Run ESLint across `src/` and `tests/`               |
| `pnpm --filter @modelscript/zener typecheck` | Run `tsc --noEmit` type verification                |
| `pnpm --filter @modelscript/zener clean`     | Remove `dist/` build artifacts                      |
