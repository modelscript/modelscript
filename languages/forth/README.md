# `@modelscript/forth`

Forth language support for ModelScript (`.fth`, `.4th`, `.forth`, `.fs`).

## Historical Overview

Created by **Charles H. Moore** in **1970** (originating at the National Radio Astronomy Observatory at Kitt Peak for telescope control and data acquisition), **Forth** is a compact, extensible, stack-based imperative programming language built around Reverse Polish Notation (RPN), dual data/return stacks, and threaded-code dictionary definitions (`: name ... ;`).

Because of its minimal memory footprint, deterministic execution, and interactive extensibility, Forth became a mainstay in **spacecraft flight software, embedded instrumentation, real-time control loops, and Open Firmware**.

## Capabilities in ModelScript

- **Declarative `@modelscript/dsl` Grammar (`src/language.ts`)**: Native WASM GLR specification covering colon definitions (`: ... ;`), `VARIABLE`, `2VARIABLE`, `CONSTANT`, stack manipulation (`DUP`, `SWAP`, `OVER`, `DROP`, `ROT`), control flow (`IF`/`ELSE`/`THEN`, `DO`/`LOOP`/`+LOOP`), stack comments `( ... )`, and line comments `\ ...`.
- **Cleanroom Parser & Workspace Indexing (`src/parser/`, `src/indexing.ts`)**: Parses Forth programs with accurate line/column/offset spans and content-sniffing support for `.fs` to avoid colliding with F# sources.
- **Static Linter (`src/lints/`)**: Checks syntax errors (`FTH1001`), unbalanced control flow (`FTH1002`), duplicate definitions (`FTH2001`), undefined words (`FTH2002`), invalid constant initializers (`FTH3001`), symbolic stack underflow (`FTH3002`), and unused declarations (`FTH4001`).
- **Direct DAE Arena Lowering (`src/dae/`)**: Symbolically evaluates stack arithmetic, memory fetches/stores (`@`, `!`), accumulator updates (`+!` → `der(...)`), and `MIN`/`MAX`/`IF` branches into `@modelscript/runtime`'s `DAEBuilder`.
- **LSP Services (`src/lsp.ts`)**: Diagnostics, document symbols, hover documentation for Forth words and user definitions, and context completions.
