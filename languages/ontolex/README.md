# @modelscript/ontolex

**Maturity:** Pre-Alpha · **Extensions:** `.ontolex`, `.lemon`

W3C OntoLex-Lemon / TEI Lex-0 declarative computational lexicon DSL for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) with static semantic linting, OWL 2 Functional-Style Syntax projection, and LSP tooling.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses `prefix` declarations, `lexicon <id> { ... }` blocks, `entry <id> { ... }` lexical entries, `canonical: "..."@lang` and `form "..."@lang` morphological forms, and `sense <sId> { evokes: ...; definition: ...; reference: ...; }` semantic blocks.
- **Static Linter (`lintOntolexDocument`, `lintOntolexSource`):**
  - `ONT1001` (`parse-error`): OntoLex syntax error
  - `ONT2001` (`missing-canonical-form`): Entry lacks a `canonical` form
  - `ONT2002` (`duplicate-id`): Duplicate lexicon, entry, or sense identifier
  - `ONT2003` (`undefined-lexicon-ref`): Reference to an undeclared lexicon
  - `ONT2004` (`undefined-sense-ref`): Reference to an undeclared sense
  - `ONT3001` (`invalid-bcp47-tag`): Invalid BCP-47 language tag
- **OWL 2 Projector (`projectOntolexToOwl2`):** Emits valid W3C OWL 2 Functional-Style Syntax using `ontolex:LexicalEntry`, `ontolex:Form`, `ontolex:LexicalSense`, and `ontolex:writtenRep`.
- **LSP Helpers (`src/lsp.ts`):** `validateOntolex`, `getOntolexDocumentSymbols`, `getOntolexHover`, `getOntolexCompletions`, `getOntolexDefinition`.

## Scripts

```bash
pnpm --filter @modelscript/ontolex build
pnpm --filter @modelscript/ontolex test
pnpm --filter @modelscript/ontolex lint
pnpm --filter @modelscript/ontolex typecheck
```
