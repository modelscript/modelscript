# `@modelscript/sdf` — IEEE 1497 Standard Delay Format (SDF)

Cleanroom ModelScript language package for **IEEE 1497 Standard Delay Format (SDF)** (originally standardized by Open Verilog International in 1991, later IEEE Std 1497-1999 / IEEE 1497-2001).

## Historical & Technical Overview

Standard Delay Format (SDF) is the industry-standard ASCII back-annotation format used in ASIC and FPGA EDA flows (synthesis, static timing analysis, place-and-route, and gate-level simulation) to represent:

- **Delay File Metadata**: `(SDFVERSION ...)`, `(DESIGN ...)`, `(DATE ...)`, `(VENDOR ...)`, `(PROGRAM ...)`, `(VERSION ...)`, `(DIVIDER ...)`, `(VOLTAGE ...)`, `(PROCESS ...)`, `(TEMPERATURE ...)`, and `(TIMESCALE ...)`.
- **Cell & Instance Timing**: `(CELL (CELLTYPE "...") (INSTANCE ...) ...)` blocks capturing per-instance or wildcard timing specifications.
- **Delay Specifications**: `(DELAY (ABSOLUTE ...))` and `(DELAY (INCREMENT ...))` blocks containing `(IOPATH ...)`, `(INTERCONNECT ...)`, `(PORT ...)`, and `(DEVICE ...)` entries with `(min:typ:max)` delay triples.
- **Timing Checks**: `(TIMINGCHECK ...)` constraints including `(SETUP ...)`, `(HOLD ...)`, `(SETUPHOLD ...)`, `(RECOVERY ...)`, `(REMOVAL ...)`, `(WIDTH ...)`, `(PERIOD ...)`, `(SKEW ...)`, and `(NOCHANGE ...)` with edge specifiers such as `(posedge CLK)` and `(negedge RST_N)`.

## Package Capabilities

- **DSL WASM GLR Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` specification for `.sdf` and `.sdf3` files.
- **Content-Sniffing Indexer (`src/indexing.ts`)**: Requires `/\(\s*DELAYFILE\b/i` so `.sdf` files never collide with chemical Structure-Data Files (`molfile`, `smiles`) or Gazebo/ROS `urdf` XML `.sdf` files.
- **Cleanroom Parser (`src/parser/index.ts`)**: Extracts headers, cells, delay blocks, timing checks, delay triples, comments (`//`, `/* ... */`), and source spans.
- **Domain Linter (`src/lints/index.ts`)**: Validates syntax, duplicate instances, missing `CELLTYPE`, inverted `(min:typ:max)` triples, negative delays, and timescale consistency.
- **DAE Lowering (`src/dae/index.ts`)**: Lowers cell/path typical delays and timing margins into `@modelscript/runtime`'s `DAEBuilder` linear memory arena as continuous-time propagation ODEs and algebraic timing equations.
- **LSP Services (`src/lsp.ts`)**: Diagnostics, document outline symbols, hover documentation, and completions.
