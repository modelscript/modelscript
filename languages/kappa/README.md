# @modelscript/kappa

**Maturity:** Pre-Alpha · **Extensions:** `.ka`

Kappa rule-based site-graph modeling language grammar, parser, pre-flight biological network linter, linear-memory `DAEBuilder` mass-action ODE lowering, and Language Server Protocol (LSP) services for ModelScript.

## Core Capabilities

- **WASM GLR Grammar & Parser (`parseKappa`)**: Parses Kappa (`.ka`) `%agent:`, `%init:`, `%var:`, `%obs:`, `%plot:`, and reaction rules (`'name' A(x[.]) -> A(x[1]) @ k`, reversible `<->`).
- **Pre-Flight Site-Graph Linter (`lintKappa`)**: Validates undeclared agents and sites, invalid internal states, negative rate constants, negative initial copy numbers, and dangling bond indices (`[1]` appearing != 2 times).
- **Direct `DAEBuilder` Lowering (`lowerKappaToDae`)**: Expands seed mixtures across Kappa rules into concrete site-graph species, reaction fluxes, mass-action ODEs, and algebraic `%obs:` observable equations in ModelScript's zero-GC `DAEBuilder`.
- **LSP Services (`validateKappa`, `getKappaDocumentSymbols`, `getKappaHover`)**: Diagnostics, outline symbol hierarchy, and Markdown hover inspection.

## Scripts

| Command             | Description                                              |
| ------------------- | -------------------------------------------------------- |
| `npm run build`     | Compile WASM GLR parser tables and TypeScript to `dist/` |
| `npm test`          | Run Kappa parser, linter, DAE, and LSP unit tests        |
| `npm run lint`      | Run ESLint across `src/` and `tests/`                    |
| `npm run typecheck` | Run `tsc --noEmit` type verification                     |
| `npm run clean`     | Remove `dist/` build artifacts                           |
