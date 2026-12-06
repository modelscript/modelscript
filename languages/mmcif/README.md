# @modelscript/mmcif

**Maturity:** Pre-Alpha · **Extensions:** `.cif`, `.mmcif`

PDBx/mmCIF (Macromolecular Crystallographic Information File) grammar, parser, structural integrity linter, linear-memory `DAEBuilder` structural observable lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseMmcif`)**: Parses `data_` blocks, `loop_` tables, and `_atom_site`, `_entity`, `_chem_comp`, and `_struct_asym` categories with source ranges.
- **Structural Integrity Linter (`lintMmcif`)**: Detects missing `data_` block headers, malformed Cartesian coordinates (`Cartn_x`, `Cartn_y`, `Cartn_z`), unknown chain/entity/chemical-component references, and `loop_` column mismatches.
- **Direct `DAEBuilder` Lowering (`lowerMmcifToDae`)**: Computes and lowers mass-weighted center-of-mass (`com_x`, `com_y`, `com_z`), radius of gyration (`R_g`), and structural strain observables into ModelScript's structurally square `DAEBuilder`.
- **LSP Services (`validateMmcif`, `getMmcifDocumentSymbols`, `getMmcifHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run mmCIF parser, linter, DAE, and LSP unit tests        |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
