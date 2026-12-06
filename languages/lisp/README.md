# `@modelscript/lisp` — LISP 1.5 (1958) / Macsyma (1968)

Formal `@modelscript/dsl` language specification, cleanroom parser, static analyzer, DAE arena lowering, UnifiedWorkspace indexer, and LSP services for **LISP 1.5** (John McCarthy, MIT, 1958–1962) and **Macsyma** (MIT Project MAC, 1968).

## Historical & Technical Overview

- **LISP 1.5** pioneered symbolic S-expression computing (`DEFUN`, `SETQ`, `LAMBDA`, `COND`, `LET`, `CAR`/`CDR`/`CONS`), prefix arithmetic (`(+ ...)`, `(* ...)`), and homoiconic symbolic differentiation.
- **Macsyma** (Project MAC's Symbolic Manipulator) built on LISP to introduce infix computer algebra (`:`, `:=`, `diff(...)`, `integrate(...)`, `solve(...)`, `ode2(...)`), quoted noun forms (`'diff(x, t, 2)`), and `/* ... */` comments.

## Capabilities

- **Grammar (`src/language.ts`)**: Declarative `@modelscript/dsl` GLR grammar covering S-expression special forms, quoted expressions, Macsyma infix equations/assignments, and `;` / `/* ... */` comments.
- **Parser (`src/parser/index.ts`)**: Cleanroom tokenizer and recursive-descent parser producing a typed `LispProgram` IR with exact source spans and diagnostics.
- **Linter (`src/lints/index.ts`)**: Static checks (`LISP1001`–`LISP4002`) for unbalanced parentheses, unterminated block comments, duplicate functions/parameters, undefined symbols, malformed special forms, arity mismatches, and unused local bindings.
- **DAE Lowering (`src/dae/index.ts`)**: Lowers `SETQ`/Macsyma parameter bindings, `DEFUN` algebraic functions, and `diff(...)` differential equations (including second-order state-space reduction) directly into `@modelscript/runtime`'s `DAEBuilder`.
- **Indexing & LSP (`src/indexing.ts`, `src/lsp.ts`)**: Workspace indexing for `.lsp`, `.lisp`, `.mac`, `.max` and sniffed snippets, plus diagnostics, document symbols, hover docs, and completions.
