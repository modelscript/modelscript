# @modelscript/musicxml

**Maturity:** Pre-Alpha · **Extensions:** `.musicxml`, `.mxl.xml`

MusicXML language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), exact rational measure duration validation, part declaration checks, and LSP services.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses MusicXML score documents (`<score-partwise>`, `<part-list>`, `<score-part>`, `<part-name>`, `<part>`, `<measure>`, `<attributes>`, `<divisions>`, `<time>`, `<beats>`, `<beat-type>`, `<clef>`, `<note>`, `<pitch>`, `<step>`, `<alter>`, `<octave>`, `<duration>`, `<rest>`, `<chord>`).
- **Exact Rational Measure Validator (`MXML3001`):** Validates each measure's duration sum against `<divisions> * <beats> * 4 / <beat-type>` using exact `Rational` arithmetic.
- **Structural & Pitch Lints (`MXML1002`, `MXML2001`, `MXML2002`, `MXML2003`):** Validates matching XML tags, declared `<part id>` entries against `<part-list>`, `<step>` (`A`–`G`), and `<octave>` (`0`–`9`).
- **LSP Services (`src/lsp.ts`):** `validateMusicXml`, `getMusicXmlDocumentSymbols`, `getMusicXmlHover`, `getMusicXmlCompletions`.

## Scripts

```bash
pnpm --filter @modelscript/musicxml build
pnpm --filter @modelscript/musicxml test
pnpm --filter @modelscript/musicxml lint
pnpm --filter @modelscript/musicxml typecheck
```
