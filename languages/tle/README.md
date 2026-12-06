# `@modelscript/tle` — NORAD Two-Line Element Set (1960s–1970s)

Cleanroom ModelScript language package for **NORAD TLE (Two-Line Element Set)** orbital element catalogs (`.tle`, `.3le`).

## Historical & Technical Overview

Introduced in the late 1960s and standardized in the 1970s by NORAD and NASA for the Simplified General Perturbations (`SGP` / `SGP4`) propagators, the Two-Line Element Set encodes mean Keplerian orbital elements and drag parameters in fixed 69-column punched-card records:

- **Line 0 (optional, 3LE):** Satellite common name (up to 24 characters, optionally prefixed by `0 `).
- **Line 1 (69 columns):** `1 NNNNNC NNNNNAAA YYDDD.DDDDDDDD ±.DDDDDDDD ±DDDDD-D ±DDDDD-D T NNNNC`
  - NORAD catalog number, security classification (`U`/`C`/`S`), international designator, epoch year and fractional day of year, mean motion first and second derivatives, `BSTAR` drag term, ephemeris type, element set number, and modulo-10 checksum.
- **Line 2 (69 columns):** `2 NNNNN III.IIII RRR.RRRR EEEEEEE PPP.PPPP MMM.MMMM NN.NNNNNNNNRRRRRC`
  - NORAD catalog number, inclination (deg), RAAN (deg), eccentricity (implied decimal), argument of perigee (deg), mean anomaly (deg), mean motion (rev/day), revolution number at epoch, and modulo-10 checksum.

## Package Capabilities

- **DSL Grammar (`src/language.ts`):** `@modelscript/dsl` specification compiling to WebAssembly GLR parse tables.
- **Fixed-Column Parser (`src/parser/index.ts`):** Cleanroom 69-column parser extracting Line 1/Line 2 fields, implied-decimal scientific exponents, modulo-10 checksums, and derived two-body orbital state (`a`, `T`, `h`, `E`, `nu`, `r0`, `vr0`, `omega0`).
- **Static Linter (`src/lints/index.ts`):** Diagnostics `TLE1001`–`TLE4002` covering line length, syntax completeness, duplicate catalog numbers, line 1/2 catalog mismatches, modulo-10 checksum validation, Keplerian range bounds, and decay/ephemeris warnings.
- **DAE Lowering (`src/dae/index.ts`):** Lowers orbital parameters and two-body polar differential equations (`der(r) = vr`, `der(theta) = omega`, `der(vr) = r*omega^2 - mu/r^2`, `der(omega) = -2*vr*omega/r`) into `@modelscript/runtime`'s `DAEBuilder`.
- **LSP & Workspace Indexing (`src/lsp.ts`, `src/indexing.ts`):** Column-aware hover documentation, document symbols, completions, and content-sniffed indexing for `.tle`, `.3le`, and raw 69-column TLE blocks.
