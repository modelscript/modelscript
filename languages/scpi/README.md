# `@modelscript/scpi` — SCPI / IEEE-488.2 GPIB (1978–1990)

Language package for **Standard Commands for Programmable Instruments (SCPI)** and **IEEE-488.2 General Purpose Interface Bus (GPIB)** automated bench test scripts (`.scpi`, `.gpib`).

## Historical Context

- **IEEE-488 / HP-IB (1975/1978):** Standardized the 8-bit parallel General Purpose Interface Bus originally pioneered at Hewlett-Packard for connecting digital multimeters, oscilloscopes, signal generators, and logic analyzers.
- **IEEE-488.2 (1987):** Defined common status registers, command syntax, and mandatory `*` common commands (`*IDN?`, `*RST`, `*CLS`, `*OPC?`, `*ESR?`, `*STB?`).
- **SCPI (1990):** Unified instrument-specific commands into a hierarchical tree of colon-delimited subsystem mnemonics (`:SOURce`, `:MEASure`, `:CONFigure`, `:TRIGger`, `:TIMebase`, `:CHANnel`) with short/long mnemonic abbreviations and `;` command chaining.

## Capabilities

- **DSL & WASM GLR Grammar (`./language`):** Declarative `@modelscript/dsl` specification for IEEE-488.2 common commands, SCPI subsystem trees, `;` command chaining, `#` comments, and numeric/string/mnemonic arguments.
- **Cleanroom Parser (`./parser`):** Extracts commands, canonical subsystem paths, instrument setpoints, and measurement operations with byte/line/column spans.
- **Linter (`./lints`):** Validates IEEE-488.2 common commands, query/argument contracts, positive scale/limit constraints, and initialization hygiene (`SCPI1001`–`SCPI4002`).
- **DAE Lowering (`./dae`):** Lowers instrument setpoints, voltage/current/power limits, timebase capture windows, command counts, and settling dynamics into `@modelscript/runtime`'s `DAEBuilder`.
- **Workspace Indexing & LSP (`./lsp`):** Provides `.scpi`/`.gpib` indexing with content sniffing, diagnostics, document symbols, hover documentation, and completions.
