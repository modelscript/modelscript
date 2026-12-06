# `@modelscript/blif`

BLIF — **Berkeley Logic Interchange Format** (1980s, UC Berkeley SIS) language integration for ModelScript.

## Historical & Technical Overview

Developed in the late 1980s by Robert K. Brayton's research group at the University of California, Berkeley for the **SIS** (Sequential Interactive Synthesis) and **MIS** (Multilevel Interactive Synthesis) logic synthesis systems, BLIF is the classic human-readable interchange format for combinational and sequential gate-level and finite-state-machine (FSM) digital logic netlists.

Key language features supported by `@modelscript/blif`:

- **Circuit Hierarchy & Interfaces:** `.model`, `.inputs`, `.outputs`, `.clock`, `.subckt`, `.exdc`, and `.end` netlist directives.
- **PLA Truth-Table Logic Gates:** `.names <in...> <out>` single-output Programmable Logic Array (PLA) sum-of-products covers with `0`, `1`, and `-` (don't-care) cube literals.
- **Sequential Latches & Flip-Flops:** `.latch <input> <output> [<type> <control>] [<init>]` supporting edge-triggered (`re`, `fe`), level-sensitive (`ah`, `al`), and asynchronous (`as`) storage elements with initial values (`0`, `1`, `2`, `3`).
- **Direct DAE Arena Lowering:** Lowers primary inputs, outputs, clocks, latch state variables (`pre(...)` discrete register equations and initial conditions), and `.names` Boolean sum-of-products covers directly into `@modelscript/runtime`'s linear-memory `DAEBuilder`.
- **Workspace Indexing & LSP:** Content-sniffed indexing (`.blif`, `.mv`), semantic validation (`BLIF1001`–`BLIF4002`), hierarchical document symbols, hover documentation, and completions.
