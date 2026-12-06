# @modelscript/edtf

**Maturity:** Pre-Alpha · **Extensions:** `.edtf`

ISO 8601-2 Extended Date/Time Format (EDTF) language package for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser) for uncertain, approximate, unspecified, BCE, seasonal, interval, and set/list historical chronology.

## Features

- **WASM GLR Parser (`parser.tables.bin` / `parser.wasm`):** Supports single dates (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`), negative BCE years (`-0490`), long years (`Y-170000`), uncertainty/approximation qualifiers (`?`, `~`, `%`, Level 2 component qualifiers), unspecified digits (`X`, e.g. `198X`), seasons (`21`–`24`), intervals (`/`), open/unknown bounds (`..`), sets (`[...]`), and lists (`{...}`).
- **Static Linter (`lintEdtfDocument`):**
  - `E1001` (`parse-error`): EDTF syntax error
  - `E2001` (`inverted-interval`): Inverted interval or range where `start > end`
  - `E3001` (`invalid-month`): Invalid month (`< 01` or `> 12` outside EDTF seasons `21`–`24`)
  - `E3002` (`invalid-day`): Invalid day for month/year (including leap-year validation and disallowing days on seasons)
  - `E3003` (`malformed-qualifier`): Malformed or stacked qualifiers (e.g. `??`, `?~`, `..?`)
- **Chronological Evaluator (`evaluateEdtf`):** Normalizes any EDTF expression into `{ minYear, maxYear, minDate, maxDate, uncertain, approximate, unspecified, kind, precision }`.

## Package Structure

| File               | Responsibility                                                                 |
| ------------------ | ------------------------------------------------------------------------------ |
| `src/language.ts`  | `@modelscript/dsl` ISO 8601-2 EDTF grammar and language registration (`.edtf`) |
| `src/errors.ts`    | Diagnostic rule metadata catalog (`E1001`–`E3003`)                             |
| `src/ast.ts`       | CST lowering and pure-TS EDTF AST parser                                       |
| `src/lints.ts`     | `lintEdtfDocument` static chronological linter                                 |
| `src/evaluator.ts` | `evaluateEdtf` interval/uncertainty normalization evaluator                    |
| `src/index.ts`     | Public package barrel exports                                                  |

## Scripts

```bash
pnpm --filter @modelscript/edtf build
pnpm --filter @modelscript/edtf test
pnpm --filter @modelscript/edtf lint
pnpm --filter @modelscript/edtf typecheck
```
