# `@modelscript/idl`

**IDL (Interactive Data Language)** compiler frontend, WASM GLR grammar, static analyzer, LSP services, and `DAEBuilder` lowering for ModelScript.

## Historical Background

Created by David Stern at the Laboratory for Atmospheric and Space Physics (LASP), University of Colorado in **1977** (later commercialized by Research Systems, Inc. / NV5 Geospatial), **IDL** is a vectorized, array-oriented scientific programming language widely used across **NASA** and **ESA** space-science missions, astrophysics (e.g., HST, COBE, Spitzer, Solar Dynamics Observatory), and Earth-observation remote sensing (ENVI/Landsat/MODIS).

Key language features supported by `@modelscript/idl`:

- **Procedures & Functions**: `PRO name, arg1, arg2 ... END` and `FUNCTION name, arg1, arg2 ... RETURN, val ... END`
- **Common Blocks**: `COMMON block_name, var1, var2, ...`
- **Structured Control Flow**: `FOR ... DO ... ENDFOR`, `IF ... THEN ... ELSE ... ENDIF`, `WHILE ... DO ... ENDWHILE`
- **Vector & Array Constructors**: `FINDGEN`, `FLTARR`, `DBLARR`, `INDGEN`, `LINDGEN`, `BYTARR`, `INTARR`, `LONARR`, `[a, b, ...]`
- **Visualization & I/O**: `PLOT`, `OPLOT`, `PRINT`, `CONTOUR`, `SURFACE`, keyword flags (`/YLOG`, `XTITLE=...`)
- **Comments & Continuations**: `;` line comments, `&` statement separators, `$` line continuations

## Package Capabilities

| Module       | Purpose                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `./language` | Declarative `@modelscript/dsl` WASM GLR grammar (`idlLanguage`)                                             |
| `./parser`   | Cleanroom IDL parser (`parseIdl`) producing `IdlProgram` IR with spans                                      |
| `./lints`    | Static diagnostics `IDL1001`–`IDL4002` (`lintIdl`)                                                          |
| `./dae`      | Direct lowering of parameters, array dimensions, and equations into `DAEBuilder` (`lowerIdlToDae`)          |
| `./lsp`      | Diagnostics, document symbols, hover docs, and completions                                                  |
| `./indexing` | `UnifiedWorkspace` extension & content sniffing (`.pro`, `.idl`, `PRO`/`FUNCTION` + `END`/`ENDFOR`/`ENDIF`) |

## Examples

- [`examples/01-blackbody-planck/planck.pro`](examples/01-blackbody-planck/planck.pro) — Planck blackbody spectral radiance curve (`PRO planck_spectrum`)
- [`examples/02-ndvi-grid/ndvi.idl`](examples/02-ndvi-grid/ndvi.idl) — Normalized Difference Vegetation Index (`FUNCTION compute_ndvi`)
