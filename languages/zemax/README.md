# `@modelscript/zemax` — Optical Lens Prescription (Zemax / CODE V)

Cleanroom ModelScript language package for sequential optical lens prescription formats: **Zemax** (`.zmx`, `.len`) and **Optical Research Associates CODE V** (`.seq`, 1970s–1990s).

## Historical & Technical Background

- **CODE V (1975, Optical Research Associates)**: Command-driven sequential optical design language (`LEN NEW`, `TITLE`, `EPD`, `WL`, `S`, `RDY`, `THI`, `GLA`, `GO`) used for multi-element lens optimization, aberration analysis, and tolerance design.
- **Zemax (1990s, Kenneth Moore)**: Sequential surface-table prescription format (`VERS`, `NAME`, `UNIT`, `ENPD`, `WAVM`, `SURF`, `TYPE`, `CURV`, `DISZ`, `GLAS`, `DIAM`, `CONI`) representing optical systems as ordered refracting/reflecting surfaces separated by axial thicknesses and optical glass media.

## Capabilities

- **DSL WASM GLR Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification for `.zmx`, `.len`, and `.seq` optical prescriptions.
- **Content Sniffing & Indexing (`src/indexing.ts`)**: Safe `.seq` disambiguation against `@modelscript/psse` via optical token sniffing, plus symbol indexing for lenses, apertures, wavelengths, and surfaces.
- **Cleanroom Parser & Linter (`src/parser/`, `src/lints/`)**: Parses Zemax curvature (`CURV`/`DISZ`/`GLAS`) and CODE V radius (`RDY`/`THI`/`GLA`) prescriptions with semantic diagnostics (`ZMX1001`–`ZMX4002`).
- **Paraxial DAE Lowering (`src/dae/`)**: Lowers entrance pupil diameter (`ENPD`), primary wavelength, surface curvatures, thicknesses, refractive indices, surface optical powers, marginal paraxial ray propagation, effective focal length estimate, F-number, and Airy disk radius into `@modelscript/runtime`'s `DAEBuilder`.
- **LSP Services (`src/lsp.ts`)**: Diagnostics, hierarchical document symbols, hover documentation, and completions.
