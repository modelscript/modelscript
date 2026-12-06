# @modelscript/cidoc-crm

**Maturity:** Pre-Alpha · **Extensions:** `.crm`, `.cidoc`

CIDOC-CRM (ISO 21127 v7.1.3) and LRMoo declarative cultural heritage ontology language for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser).

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Parses `prefix`, `entity`, `timespan ... edtf ...`, and `triple` declarations.
- **ISO 21127 CIDOC-CRM v7.1.3 & LRMoo Registry (`src/registry.ts`):** Built-in class and property definitions with transitive multiple-inheritance subclass checking and domain/range specifications.
- **Static & Temporal Linter (`lintCidocCrmDocument`, `lintCidocCrmSource`):**
  - `CRM1001`: Syntax / parse error
  - `CRM2001`: Unknown CIDOC-CRM / LRMoo class
  - `CRM2002`: Unknown CIDOC-CRM / LRMoo property
  - `CRM2003`: Undefined entity / timespan reference
  - `CRM2004`: Duplicate entity / timespan declaration
  - `CRM3001`: Property domain mismatch (subclass-aware)
  - `CRM3002`: Property range mismatch (subclass-aware)
  - `CRM4001`: Temporal anachronism (activity carried out by a person outside their Birth–Death lifespan)
  - `CRM4002`: Invalid EDTF date or interval expression
- **Projections (`src/projections.ts`):**
  - `projectCidocToOwl2Functional`: Exports valid W3C OWL 2 Functional-Style Syntax
  - `projectCidocToSparqlInsert`: Exports valid W3C SPARQL 1.1 `INSERT DATA`

## Scripts

```bash
pnpm --filter @modelscript/cidoc-crm build
pnpm --filter @modelscript/cidoc-crm test
pnpm --filter @modelscript/cidoc-crm lint
pnpm --filter @modelscript/cidoc-crm typecheck
```
