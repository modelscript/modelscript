# @modelscript/cqp

**Maturity:** Pre-Alpha · **Extensions:** `.cqp`

Corpus Query Processor (CQP) query DSL language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) with static semantic linting, a compiled token-sequence pattern matcher (`executeCqpQuery`), and LSP tooling.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses CQP token attribute expressions (`[word="..." & pos="NOUN"]+`), boolean operators (`&`, `|`, `!`), grouping (`(...)`), quantifiers (`+`, `*`, `?`, `{m,n}`), named captures (`a:[...]`), and structural `within` constraints (`within s;`).
- **Static Linter (`lintCqpDocument`, `lintCqpSource`):**
  - `CQP1001` (`parse-error`): CQP syntax error
  - `CQP2001` (`unknown-within-tag`): Unknown structural `within` tag
  - `CQP2002` (`empty-query`): Empty CQP query
  - `CQP3001` (`invalid-regex`): Invalid regular expression literal in attribute match
  - `CQP3002` (`invalid-quantifier`): Invalid quantifier bounds (`min > max`)
- **Query Engine (`executeCqpQuery`):** Evaluates CQP patterns over `CqpToken[]` streams with named capture extraction and `within` boundary enforcement.
- **LSP Helpers (`src/lsp.ts`):** `getCqpDocumentSymbols`, `getCqpHover`, `getCqpCompletions`, `validateCqp`.

## Scripts

```bash
pnpm --filter @modelscript/cqp build
pnpm --filter @modelscript/cqp test
pnpm --filter @modelscript/cqp lint
pnpm --filter @modelscript/cqp typecheck
```
