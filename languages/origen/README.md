# `@modelscript/origen`

Historical & technical language support for **ORNL ORIGEN / ORIGEN2** (_Oak Ridge Isotope Generation and Depletion Code_, 1973, Oak Ridge National Laboratory) inside ModelScript.

## Historical Background

Originally developed by M. J. Bell (ORNL-4628, 1973) and later expanded into **ORIGEN2** by A. G. Croff (ORNL/TM-7175, 1980) at Oak Ridge National Laboratory, ORIGEN computes the time-dependent buildup, transmutation, and radioactive decay of nuclear fuel, structural materials, and fission products across reactor irradiation and post-irradiation cooling intervals.

Using the matrix exponential method to solve coupled linear **Bateman equations** for hundreds of actinide, activation, and fission-product nuclides identified by six-digit **ZAI** (`ZZAAAM`) identifiers:

$$\frac{dN_i}{dt} = \sum_{j \neq i} \lambda_{j \to i} N_j + \phi \sum_{k \neq i} \sigma_{k \to i} N_k - (\lambda_i + \phi \sigma_{a,i}) N_i$$

ORIGEN decks encode run titles (`TIT`), heavy-metal basis (`BAS`), cross-section and decay libraries (`LIB`, `PHO`), initial nuclide inventories (`INP` + ZAI/mass cards), irradiation intervals (`IRP`), decay cooling intervals (`DEC`), and tabular output controls (`OUT`, `OPTL`, `END`).

## Capabilities

- **DSL Grammar (`src/language.ts`):** Declarative `@modelscript/dsl` grammar targeting `.ori`, `.origen`, and `.o2` decks for WebAssembly GLR parser generation.
- **Parser (`src/parser/index.ts`):** Cleanroom card-deck parser for `TIT`, `BAS`, `LIB`, `PHO`, `INP`, `IRP`, `DEC`, `OUT`, `OPTL`, `END`, and ZAI nuclide inventory cards.
- **Static Linting (`src/lints/index.ts`):** Diagnostic checks (`ORI1001`–`ORI4002`) for deck syntax errors, duplicate nuclides, invalid `ZZAAAM` ZAI identifiers, negative concentrations, invalid irradiation/decay durations, and missing `END` or `OUT` cards.
- **Direct DAE Lowering (`src/dae/index.ts`):** Lowers nuclide concentrations, nuclear decay constants $\lambda_i$, step parameters, and Bateman decay ODEs `der(N_i) = -lambda_i * N_i` directly into `@modelscript/runtime`'s `DAEBuilder` arena.
- **Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`):** Workspace indexing with content sniffing, diagnostics, hierarchical document symbols, hover documentation, and completions.
