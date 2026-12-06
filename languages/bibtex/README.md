# @modelscript/bibtex

**Maturity:** Pre-Alpha · **Extensions:** `.bib`

BibTeX and BibLaTeX language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) for bibliographic verification, `@string` macro resolution, EDTF date checking, and CSL-JSON projection.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses `@article`, `@book`, `@inproceedings`, `@manuscript`, `@collection`, `@misc`, `@string`, `@preamble`, `@comment`, nested `{...}` braced values, `"..."` quoted strings, `#` string concatenation, and numeric values.
- **Static Linter (`lintBibtexDocument`):**
  - `B1001` (`parse-error`): BibTeX syntax error
  - `B2001` (`duplicate-citation-key`): Duplicate citation key across entries
  - `B2002` (`undefined-macro`): Undefined `@string` macro reference
  - `B3001` (`missing-required-field`): Missing required fields per entry type (`article`, `book`, `inproceedings`, `manuscript`)
  - `B3002` (`invalid-year-or-edtf`): Invalid `year` or BibLaTeX EDTF `date` value
- **CSL-JSON Projection (`bibtexToCslJson`):** Resolves `@string` macros and `#` concatenations, parses author/editor names into structured CSL name variables, and outputs standard CSL-JSON item objects.

## Package Structure

| File              | Responsibility                                                                |
| ----------------- | ----------------------------------------------------------------------------- |
| `src/language.ts` | `@modelscript/dsl` BibTeX/BibLaTeX grammar and language registration (`.bib`) |
| `src/errors.ts`   | Diagnostic rule metadata catalog (`B1001`–`B3002`)                            |
| `src/ast.ts`      | CST lowering and pure-TS BibTeX AST parser                                    |
| `src/lints.ts`    | `lintBibtexDocument` static bibliographic linter                              |
| `src/csl.ts`      | `bibtexToCslJson` CSL-JSON projection helper                                  |
| `src/index.ts`    | Public package barrel exports                                                 |

## Scripts

```bash
pnpm --filter @modelscript/bibtex build
pnpm --filter @modelscript/bibtex test
pnpm --filter @modelscript/bibtex lint
pnpm --filter @modelscript/bibtex typecheck
```
