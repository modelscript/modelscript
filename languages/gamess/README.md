# `@modelscript/gamess` — GAMESS / MOPAC (1970s–1980s)

Cleanroom `@modelscript/dsl` language specification, parser, semantic linter, LSP services, UnifiedWorkspace indexer, and `DAEBuilder` lowering for **GAMESS** (General Atomic and Molecular Electronic Structure System, NRCC / Ames Lab, late 1970s–1980s) and **MOPAC** (Molecular Orbital PACkage, J. J. P. Stewart / QCPE, 1983) quantum chemistry input decks.

## Supported Input Formats

- **GAMESS Input Decks (`.gms`)**:
  - Fortran-style namelist groups (`$CONTRL`, `$SYSTEM`, `$BASIS`, `$SCF`, `$STATPT`, `$GUESS`, `$DATA`, etc.) terminated by `$END`.
  - Control and basis parameters (`SCFTYP`, `RUNTYP`, `ICHARG`, `MULT`, `TIMLIM`, `MEMORY`, `GBASIS`, `NGAUSS`, `NDFUNC`).
  - `$DATA` molecular specification with title line, Schoenflies point-group symmetry (`C1`, `CNV`, `CS`, `CI`, `DNH`, etc.), and Cartesian atomic coordinates (`Symbol  Charge  X  Y  Z`).
  - `!` end-of-line comments.
- **MOPAC & Z-Matrix Decks (`.mop`, `.zmat`)**:
  - Semi-empirical Hamiltonian and optimization keyword headers (`PM3`, `AM1`, `MNDO`, `MINDO3`, `EF`, `PRECISE`, `CHARGE=...`, `SINGLET`, `DOUBLET`, `TRIPLET`).
  - Title/description cards and internal Z-matrix or Cartesian geometry records with optimization flags and atom connectivity indices (`na`, `nb`, `nc`).

## Package Architecture

- `src/language.ts`: Declarative `@modelscript/dsl` WASM GLR grammar (`gamessLanguage`).
- `src/parser/index.ts`: Cleanroom parser (`parseGamess`) producing a `GamessProgram` IR with line/column spans, symmetry-aware atom counts, electron counts, and molecular mass estimates.
- `src/lints/index.ts`: Static validator (`lintGamess`) checking group closure, duplicate parameters, unknown element symbols, electron/multiplicity parity, and Z-matrix connectivity bounds.
- `src/dae/index.ts`: Direct `DAEBuilder` lowering (`lowerGamessToDae`) emitting charge, multiplicity, electron count, molecular mass summation equations, and SCF/geometry relaxation dynamics.
- `src/indexing.ts`: UnifiedWorkspace indexer (`gamessIndexing`) with extension and keyword/namelist content sniffing.
- `src/lsp.ts`: Diagnostics, hierarchical document symbols, markdown hover docs, and completions.
