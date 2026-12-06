# `@modelscript/bondgraph` — ENPORT / Bond Graph

Compiler, static analyzer, LSP, and `DAEBuilder` lowering support for **ENPORT / Bond Graph** (`.bg`, `.enp`, `.enport`), the acausal multi-domain physical modeling notation introduced by **Henry M. Paynter** (1959–1961) and formalized in the **ENPORT** simulation software by **Dean C. Karnopp** and **Ronald C. Rosenberg** (1968–1975).

## Historical & Technical Overview

Bond graphs model energy exchange across physical domains via directed **power bonds** (`A -> B`) carrying conjugate **effort** ($e$) and **flow** ($f$) variables whose product is instantaneous power ($P = e \cdot f$):

- **1-port Sources**: `SE` (Effort Source), `SF` (Flow Source)
- **1-port Energy Storage**: `I` (Inertance / Inductance, momentum state $p$ with $\dot{p} = e, f = p / I$), `C` (Compliance / Capacitance, displacement state $q$ with $\dot{q} = f, e = q / C$)
- **1-port Dissipation**: `R` (Resistance / Damper, $e = R \cdot f$)
- **2-port Transducers**: `TF` (Transformer, $e_1 = m e_2, f_2 = m f_1$), `GY` (Gyrator, $e_1 = r f_2, e_2 = r f_1$)
- **Power-Conserving Junctions**:
  - `0`-junction (common effort, $\sum \sigma_i f_i = 0$)
  - `1`-junction (common flow, $\sum \sigma_i e_i = 0$)

## Package Exports

- `@modelscript/bondgraph` — Main barrel re-exporting parser, grammar, indexing, lints, DAE lowering, and LSP services
- `@modelscript/bondgraph/language` — Declarative `@modelscript/dsl` WASM GLR grammar (`bondgraphLanguage`)
- `@modelscript/bondgraph/parser` — Cleanroom parser (`parseBondgraph`)
- `@modelscript/bondgraph/lints` — Domain topology and parameter linter (`lintBondgraph`)
- `@modelscript/bondgraph/dae` — Direct lowering into `@modelscript/runtime`'s `DAEBuilder` (`lowerBondgraphToDae`)
- `@modelscript/bondgraph/lsp` — Diagnostics, document symbols, hover, and completions
