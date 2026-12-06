# @modelscript/cobra

**Maturity:** Pre-Alpha · **Extensions:** `.cobra.json`, `.escher.json`, `.cobra`, `.escher`

COBRA JSON and Escher genome-scale metabolic model (GEM) grammar, parser, constraint-based reconstruction linter, linear-memory `DAEBuilder` stoichiometric ODE lowering (`d[m]/dt = S*v`), and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseCobra`)**: Parses COBRApy JSON models (`metabolites`, `reactions`, `genes`, `compartments`, `lower_bound`, `upper_bound`, `objective_coefficient`, `gene_reaction_rule`) and Escher metabolic pathway JSON maps with source ranges.
- **Metabolic Reconstruction Linter (`lintCobra`)**: Validates undefined metabolite references in reaction stoichiometry, inverted flux bounds (`lower_bound > upper_bound`), missing objective reactions, undefined compartments, undefined gene-reaction rules, and duplicate identifiers.
- **Direct `DAEBuilder` Lowering (`lowerCobraToDae`)**: Compiles metabolite concentrations `M_i`, reaction flux bounds (`lb_r`, `ub_r`, `v_r`), objective observable `Z_obj`, and stoichiometric balance ODEs `der(M_i) = sum(S_{i,r} * v_r)` into a structurally square `DAEBuilder`.
- **LSP Services (`validateCobra`, `getCobraDocumentSymbols`, `getCobraHover`)**: Diagnostics, outline symbol hierarchy (compartments, metabolites, reactions, genes), and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run COBRA/Escher parser, linter, DAE, and LSP tests      |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
