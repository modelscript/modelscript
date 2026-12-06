# `@modelscript/ada`

Ada 83 / Ada 95 (1980–1995, U.S. Department of Defense) language integration for ModelScript.

## Historical & Technical Overview

Designed by Jean Ichbiah and the CII Honeywell Bull team for the U.S. Department of Defense High Order Language Working Group (MIL-STD-1815 / ANSI/MIL-STD-1815A-1983, followed by ISO/IEC 8652:1995 / Ada 95), Ada was created specifically for long-lived, mission-critical embedded, avionics, guidance, and real-time control systems.

Key language features supported by `@modelscript/ada`:

- **Modular Compilation Units:** `with` / `use` context clauses, `package` specifications (`.ads`) and `package body` implementations (`.adb`), plus standalone `.ada` units.
- **Strong Numeric & Range Typing:** Floating-point `digits`, fixed-point `delta`, and explicit `range` constraints (`type Angle_Deg is digits 6 range -180.0 .. 180.0;`), `subtype` refinements, and enumerations.
- **Subprograms & Concurrency:** `procedure` and `function` specifications/bodies with `in`, `out`, and `in out` parameter modes, plus `task` and Ada 95 `protected` objects.
- **Direct DAE Arena Lowering:** Lowers numeric `constant` parameters, input/output subprogram ports, continuous/discrete state variables, and numeric assignment equations directly into `@modelscript/runtime`'s linear-memory `DAEBuilder`.
- **Workspace Indexing & LSP:** Content-sniffed indexing, semantic validation (`ADA1001`–`ADA4002`), hierarchical document symbols, hover documentation, and completions.
