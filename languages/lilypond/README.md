# @modelscript/lilypond

**Maturity:** Pre-Alpha · **Extensions:** `.ly`

GNU LilyPond engraving language implementation for ModelScript, built with `@modelscript/dsl` (native WebAssembly GLR parser), exact rational bar-check validation, pitch/duration verification, and LSP services.

## Features

- **WASM GLR Parser (`parser.tables.bin`):** Parses LilyPond `\version`, `\header`, `\score`, `\new Staff`, `\relative`, `\key`, `\time`, `\clef`, `{ ... }`, `<< ... >>`, note tokens (`c'4`, `fis''8.`), rests (`r4`), chords (`<c e g>4`), bar checks (`|`), and `%` / `%{ ... %}` comments.
- **Header & Structural Lints (`LY1002`, `LY2001`):** Detects missing `\version` statements and unclosed `{ ... }` or `<< ... >>` blocks.
- **Pitch, Duration & Bar-Check Validation (`LY3001`, `LY3002`):** Validates LilyPond pitch names and power-of-2 durations, and verifies every bar check `|` against the active `\time` signature using exact `Rational` arithmetic (with sticky durations, `\partial`, chords, and `\tuplet`).
- **LSP Services (`src/lsp.ts`):** `validateLilypond`, `getLilypondDocumentSymbols`, `getLilypondHover`, `getLilypondCompletions`.

## Scripts

```bash
pnpm --filter @modelscript/lilypond build
pnpm --filter @modelscript/lilypond test
pnpm --filter @modelscript/lilypond lint
pnpm --filter @modelscript/lilypond typecheck
```
