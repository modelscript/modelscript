# @modelscript/tei

**Maturity:** Pre-Alpha · **Extensions:** `.tei`, `.epidoc.xml`

TEI P5 & EpiDoc XML language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) for digital textual scholarship, manuscript transcription, critical apparatus, standoff annotation layers, and CIDOC-CRM knowledge graph extraction.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses TEI P5 and EpiDoc XML documents (`<TEI>`, `<teiHeader>`, `<text>`, `<body>`, `<div>`, `<ab>`, `<p>`, `<lg>`, `<l>`, `<app>`, `<lem>`, `<rdg>`, `<persName>`, `<placeName>`, `<date>`, `<lb/>`, `<pb/>`, `<supplied>`, `<gap>`, `<listWit>`, `<witness>`).
- **Static Linter (`lintTeiDocument`):**
  - `T1001` (`parse-error`): XML / TEI syntax error
  - `T1002` (`mismatched-tag`): Opening and closing XML tag names do not match
  - `T2001` (`undeclared-witness`): Undeclared witness siglum referenced in `@wit`
  - `T2002` (`broken-reference`): Broken `#id` internal pointer in `@ref` or `@target`
  - `T3001` (`missing-tei-header`): Missing required `<teiHeader>` in `<TEI>`
  - `T3002` (`empty-app`): Empty `<app>` critical apparatus entry without `<lem>` or `<rdg>`
  - `T4001` (`invalid-gap-attribute`): Invalid `<gap>` attributes (negative or non-numeric `@quantity`, `@atLeast`, `@atMost`)
- **Standoff Lowering (`lowerTeiToStandoffSpans` / `lowerTeiToStandoffArena`):** Extracts normalized plain text alongside overlapping standoff annotation spans across `structure`, `layout`, `editorial`, and `named-entities` layers.
- **CIDOC-CRM Extraction (`extractTeiCidocTriples`):** Projects TEI persons (`crm:E21_Person`), places (`crm:E53_Place`), dates (`crm:E52_Time-Span`), and manuscript witnesses (`crm:E22_Human-Made_Object`) into CIDOC-CRM RDF triples.

## Package Structure

| File              | Responsibility                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/language.ts` | `@modelscript/dsl` TEI P5 / EpiDoc grammar and language registration (`.tei`, `.epidoc.xml`)                  |
| `src/errors.ts`   | Diagnostic rule metadata catalog (`T1001`–`T4001`)                                                            |
| `src/ast.ts`      | CST inspection helpers and TEI P5 / EpiDoc element tree model                                                 |
| `src/lints.ts`    | `lintTeiDocument` static semantic linter                                                                      |
| `src/standoff.ts` | Standoff span lowering (`lowerTeiToStandoffSpans`) and CIDOC-CRM triple extraction (`extractTeiCidocTriples`) |
| `src/index.ts`    | Public package barrel exports                                                                                 |

## Scripts

```bash
pnpm --filter @modelscript/tei build
pnpm --filter @modelscript/tei test
pnpm --filter @modelscript/tei lint
pnpm --filter @modelscript/tei typecheck
```
