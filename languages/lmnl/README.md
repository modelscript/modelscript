# `@modelscript/lmnl`

Layered Markup and Annotation Language (LMNL) support for ModelScript (`[tag}...{tag]`, annotations `[n}1{n]`, empty milestones `[lb]`, overlapping ranges, standoff span lowering, and LSP tooling).

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Conflict-free `@modelscript/dsl` specification for `.lmnl` documents covering range tags (`[tag}...{tag]`), inline annotations (`[n}1{n]`), empty milestones (`[lb]`), and comments (`[!-- ... --]`).
- **Static Linting (`src/lints.ts`)**:
  - `LMNL1001` (`parse-error`): Syntax errors in LMNL markup.
  - `LMNL2001` (`unclosed-tag`): Range opening tag `[tag}` never closed.
  - `LMNL2002` (`mismatched-tag`): Range closing tag `{tag]` with no matching open `[tag}`.
  - `LMNL2003` (`malformed-annotation`): Unclosed, mismatched, or malformed annotation inside a tag header.
- **Standoff Lowering (`src/standoff.ts`)**: `lowerLmnlToStandoffSpans(source)` extracts plain base text, overlapping range spans, annotations, and milestones.
- **LSP Services (`src/lsp.ts`)**: `validateLmnl`, `getLmnlDocumentSymbols`, `getLmnlHover`, and `getLmnlCompletions`.
