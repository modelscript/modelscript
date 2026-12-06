# `@modelscript/tagml`

Text-As-Graph Markup Language (TAGML) support for ModelScript (`[tag+layer attr="val">...<tag]`, milestones `[lb|]`, overlapping hierarchies, standoff span lowering, static diagnostics, and LSP services).

## Features

- **Native WASM GLR Grammar (`src/language.ts`)**: Conflict-free `@modelscript/dsl` specification for `.tagml` documents covering open tags (`[tag+layer attr="val">`), close tags (`<tag+layer]`), milestones (`[lb|]`), layer annotations (`+layer1,layer2`), and comments (`[! ... !]`).
- **Static Linting (`src/lints.ts`)**:
  - `TML1001` (`parse-error`): Syntax errors in TAGML markup.
  - `TML2001` (`unclosed-tag`): Opening tag never closed.
  - `TML2002` (`mismatched-tag`): Closing tag with no matching open tag or mismatched tag name.
  - `TML2003` (`mismatched-layer`): Layer annotation mismatch between opening and closing tags.
  - `TML2004` (`invalid-milestone`): Malformed milestone syntax (`[|]`, `[lb|extra]`, XML-style `[lb/]`).
  - `TML3001` (`duplicate-id`): Duplicate `@id` annotation across markup elements.
- **Standoff Lowering (`src/standoff.ts`)**: `lowerTagmlToStandoffSpans(source)` extracts plain base text and overlapping layer-indexed standoff spans and milestones.
- **LSP Services (`src/lsp.ts`)**: `getTagmlDocumentSymbols`, `getTagmlHover`, `getTagmlCompletions`, and `validateTagml`.
