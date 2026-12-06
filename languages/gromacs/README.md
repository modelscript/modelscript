# @modelscript/gromacs

**Maturity:** Pre-Alpha · **Extensions:** `.mdp`, `.top`, `.itp`

GROMACS molecular dynamics parameter (`.mdp`) and topology (`.top`, `.itp`) grammar, parser, pre-flight thermostat/barostat/timestep linter, linear-memory `DAEBuilder` thermodynamic observable lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseGromacs`)**: Parses GROMACS `.mdp` simulation parameters (`integrator`, `dt`, `nsteps`, `tcoupl`, `pcoupl`, `ref_t`, `ref_p`, `coulombtype`) and `.top` sections (`[ moleculetype ]`, `[ atoms ]`, `[ system ]`, `[ molecules ]`) with source ranges.
- **Pre-Flight MD Linter (`lintGromacs`)**: Detects excessive `dt` stability bounds, non-positive `dt`, zero or negative `nsteps`, missing thermostat (`ref_t`, `tau_t`, `tc-grps`) or barostat (`ref_p`, `tau_p`, `compressibility`) parameters, and missing topology `[ system ]` declarations.
- **Direct `DAEBuilder` Lowering (`lowerGromacsToDae`)**: Lowers GROMACS MD ensemble observables (temperature `T`, pressure `P`, kinetic energy `E_kin`, potential energy `E_pot`, total energy `E_total`) and thermostat/barostat relaxation ODEs into ModelScript's structurally square `DAEBuilder`.
- **LSP Services (`validateGromacs`, `getGromacsDocumentSymbols`, `getGromacsHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run GROMACS parser, linter, DAE, and LSP unit tests      |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
