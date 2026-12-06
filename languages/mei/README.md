# @modelscript/mei

**Maturity:** Pre-Alpha · **Extensions:** `.mei`

Music Encoding Initiative (MEI XML) language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), exact rational meter arithmetic, pitch validation, and parallel fifths/octaves counterpoint analysis.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses MEI XML documents (`<mei>`, `<meiHead>`, `<music>`, `<body>`, `<mdiv>`, `<score>`, `<scoreDef>`, `<staffGrp>`, `<staffDef>`, `<section>`, `<measure>`, `<staff>`, `<layer>`, `<note>`, `<rest>`, `<chord>`, `<beam>`, `<app>`, `<lem>`, `<rdg>`).
- **Exact Rational Meter Checker (`MEI3002`):** Validates each `<layer>` duration against active `@meter.count`/`@meter.unit` using exact GCD-reduced `Rational` fractions for `@dur` (`long`, `breve`, `1`, `2`, `4`, `8`, `16`, `32`, `64`) and `@dots`.
- **Pitch & Measure Lints (`MEI2001`, `MEI2002`, `MEI3001`):** Validates `@pname` (`a`–`g`), `@oct` (`0`–`9`), and non-empty `<measure>` elements.
- **Voice-Leading Analysis (`MEI4001`, `MEI4002`):** Detects parallel fifths and parallel octaves across simultaneous voices/staves.

## Scripts

```bash
pnpm --filter @modelscript/mei build
pnpm --filter @modelscript/mei test
pnpm --filter @modelscript/mei lint
pnpm --filter @modelscript/mei typecheck
```
