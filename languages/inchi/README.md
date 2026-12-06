# @modelscript/inchi

**Maturity:** Pre-Alpha · **Extensions:** `.inchi`, `.smarts`, `.smirks`

IUPAC International Chemical Identifier (InChI), SMARTS substructure query pattern, and Reaction SMIRKS (`A>>B`) grammar, parser, chemical structure linter, linear-memory `DAEBuilder` elemental stoichiometry & charge lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseInchi`)**: Parses IUPAC `InChI=1S/...` and `InChI=1/...` layered identifiers (formula, connectivity `/c`, hydrogens `/h`, charge `/q`, protonation `/p`, stereochemistry `/b`, `/t`, `/m`, `/s`, isotopic `/i`, `InChIKey=`, `AuxInfo=`), SMARTS substructure queries, and Reaction SMIRKS (`A>>B` / `A>M>B`) with source ranges.
- **Cheminformatics Linter (`lintInchi`)**: Validates InChI version prefixes, missing or malformed formula layers, unrecognized InChI layers, unbalanced SMARTS/SMIRKS brackets and parentheses, unclosed ring closures, and reaction stoichiometry/charge imbalances.
- **Direct `DAEBuilder` Lowering (`lowerInchiToDae`)**: Compiles elemental atom counts, formal charge, molecular weight, degree of unsaturation, reaction conservation residuals, and total elemental/charge inventories into a structurally square `DAEBuilder`.
- **LSP Services (`validateInchi`, `getInchiDocumentSymbols`, `getInchiHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                                |
| ------------------- | ---------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/`   |
| `npm test`          | Run InChI/SMARTS/SMIRKS parser, linter, DAE, and LSP tests |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                      |
| `npm run typecheck` | Run `tsc --noEmit` type verification                       |
| `npm run clean`     | Remove `dist/` build artifacts                             |
