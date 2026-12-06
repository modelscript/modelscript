# `@modelscript/matlab` — Classic MATLAB M-File (1984)

Historical and technical language support in ModelScript for **Classic MATLAB M-Files** (introduced with PC-MATLAB in 1984 by Cleve Moler, Jack Little, and Steve Bangert at The MathWorks).

## Historical Overview

Following Cleve Moler's late-1970s Fortran-based "Matrix Laboratory" built around LINPACK and EISPACK, PC-MATLAB (1984) introduced a C-rewritten interpreter and the **M-file** (`.m`) script and function format. Classic 1980s–1990s M-files established enduring scientific computing idioms:

- `function [out1, out2] = name(in1, in2)` function definitions and script files
- Rectangular matrix literals `[1 2; 3 4]` and column vectors `[dx; dy; dz]`
- Conjugate transpose `'` and non-conjugate transpose `.'`
- Elementwise array operators `.*`, `./`, `.\`, `.^` and colon range expressions `start:step:stop`
- Structured control flow: `for ... end`, `while ... end`, `if ... elseif ... else ... end`
- Classical Runge-Kutta ODE solvers `ode23` and `ode45`
- `%` line comments and `...` line continuations

## Package Architecture

- `src/language.ts` — Declarative `@modelscript/dsl` grammar specification (`matlabLanguage`)
- `src/parser/index.ts` — Cleanroom Classic MATLAB M-file parser (`parseMatlab`)
- `src/indexing.ts` — `UnifiedWorkspace` indexing with MATPOWER `.m` collision disambiguation (`mpc.`, `caseformat`, `function mpc`)
- `src/lints/index.ts` — Static diagnostics (`MAT1001`–`MAT4002`)
- `src/dae/index.ts` — Direct lowering of parameters, continuous/discrete variables, algebraic assignments, and ODE right-hand sides into `@modelscript/runtime`'s `DAEBuilder`
- `src/lsp.ts` — Diagnostics, document symbols, hover documentation, and completions
