# @modelscript/annisql

**Maturity:** Pre-Alpha · **Extensions:** `.aql`, `.annis`

ANNIS Query Language (AQL) multilevel corpus linguistics query package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) with static semantic linting, span/hierarchy query evaluation (`executeAnnisQuery`), and LSP tooling.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses AQL node expressions (`tok="...", pos=/.../`), node references (`#1`, `#2`), precedence (`.`, `.*`, `.1,3`), dominance (`>`, `>*`, `>secedge`), span alignment (`_=_`, `_o_`, `_i_`, `_l_`, `_r_`), and pointing dependency relations (`->dep[...]`).
- **Static Linter (`lintAnnisqlDocument`, `lintAnnisqlSource`):**
  - `AQL1001` (`parse-error`): AQL syntax error
  - `AQL2001` (`undefined-node-ref`): Undefined `#N` node reference in relation constraint
  - `AQL2002` (`empty-query`): Empty ANNIS query
  - `AQL3001` (`invalid-regex`): Invalid regular expression literal
- **Span Query Engine (`executeAnnisQuery`):** Evaluates AQL queries over `AnnisSpanRecord[]` multilevel annotations and returns matched node-tuple bindings.
- **LSP Helpers (`src/lsp.ts`):** `validateAnnisql`, `getAnnisqlDocumentSymbols`, `getAnnisqlHover`, `getAnnisqlCompletions`.

## Scripts

```bash
pnpm --filter @modelscript/annisql build
pnpm --filter @modelscript/annisql test
pnpm --filter @modelscript/annisql lint
pnpm --filter @modelscript/annisql typecheck
```
