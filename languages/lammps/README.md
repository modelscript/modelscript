# @modelscript/lammps

**Maturity:** Pre-Alpha · **Extensions:** `.in`, `.lmp`, `.lammps`

LAMMPS (Large-scale Atomic/Molecular Massively Parallel Simulator) molecular dynamics input script grammar, parser, pre-flight integrator & force-field linter, linear-memory `DAEBuilder` thermodynamic observable lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseLammps`)**: Parses LAMMPS scripts (`units`, `atom_style`, `pair_style`, `pair_coeff`, `fix`, `timestep`, `run`, `thermo`, `velocity`, `variable`, `compute`, `mass`) with source ranges.
- **Pre-Flight MD Linter (`lintLammps`)**: Validates missing `pair_coeff` coefficients, missing time integrator (`fix nve/nvt/npt`), unit-aware excessive `timestep` stability bounds, and non-positive force-field/timestep values.
- **Direct `DAEBuilder` Lowering (`lowerLammpsToDae`)**: Lowers MD ensemble observables (temperature `T`, pressure `P`, kinetic energy `E_kin`, potential energy `E_pot`, total energy `E_total`) and thermostat/barostat relaxation ODEs into ModelScript's zero-GC `DAEBuilder`.
- **LSP Services (`validateLammps`, `getLammpsDocumentSymbols`, `getLammpsHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run LAMMPS parser, linter, DAE, and LSP unit tests       |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
